import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Session } from '../shared.ts'
import { voicePlan, type SimDevice } from '../sim.ts'
import { seed } from '../server/seed.ts'
import { voicePipeline } from '../server/voicePipeline.ts'
import { Frame, Stage } from '../server/voiceFrames.ts'
import { voiceRecognition } from '../server/voiceRecognition.ts'
import { realtimeGate } from '../server/realtimeGate.ts'
import { arbitrate } from '../server/simArbitration.ts'
import type { CallContext } from '../server/voiceContext.ts'

const text = '查订单 SC-20260519'
function fixture() {
  const state = seed(false)
  const session: Session = {
    id: 's',
    name: 'test',
    channel: 'sim',
    agentId: 'mia',
    status: 'active',
    messages: [],
    intents: [],
    createdAt: 1,
    updatedAt: 1,
  }
  state.sessions = [session]
  const device: SimDevice = {
    id: 'a',
    agentId: 'mia',
    status: 'connected',
    engine: 'realtime',
    provider: 'openai',
    realtimeRouting: 'guided',
    canDial: false,
    ready: true,
    rxBytes: 0,
    txBytes: 0,
  }
  const controller = new AbortController()
  const { signal } = controller
  const counts = { lookups: 0, generated: 0, discarded: 0, notified: 0 }
  let allowed = true
  const pipeline = voicePipeline(device, state, session, signal, {
    guide(_session, input, early) {
      counts.lookups++
      assert.equal(input, text)
      assert.equal(early, true)
      return { instructions: 'PRIVATE', current: () => allowed, steps: ['intent', 'order'] }
    },
    onTranscript() {
      counts.notified++
    },
  })
  let pending = ''
  const gate = realtimeGate(pipeline.gate!, 'base', {
    create() {
      counts.generated++
    },
    update(s) {
      pending = s
    },
    discard() {
      counts.discarded++
    },
  })
  gate.commit()
  gate.delta(text)
  assert.ok(pending)
  const confirm = () => gate.updated(pending)
  return {
    device,
    state,
    session,
    pipeline,
    signal,
    controller,
    gate,
    counts,
    confirm,
    revoke() {
      allowed = false
    },
  }
}

for (const first of ['ack', 'final'])
  test('Rust 控制帧 · ' + first + ' 先到仍只生成一次、只授权一次', () => {
    const { pipeline, gate, counts, confirm } = fixture()
    if (first === 'ack') confirm()
    else gate.final(text + '。')
    assert.equal(counts.generated, first === 'ack' ? 1 : 0)
    if (first === 'ack') gate.final(text + '。')
    else confirm()
    confirm()
    assert.equal(gate.admit(), true)
    assert.equal(pipeline.admit(text + '。'), true)
    const trace = pipeline.take()
    assert.deepEqual(counts, { lookups: 1, generated: 1, discarded: 0, notified: 1 })
    assert.equal(trace?.early, true)
    assert.equal(trace?.status, 'applied')
    assert.doesNotMatch(JSON.stringify(trace), /PRIVATE|20260519/)
    assert.throws(() => pipeline.take())
    gate.close()
  })

test('Rust 控制帧 · 两个话段相互隔离，打断后不接受迟到确认或播放', () => {
  const a = fixture(),
    b = fixture()
  a.controller.abort()
  a.confirm()
  assert.equal(a.counts.generated, 0)
  assert.equal(a.counts.discarded, 1)
  assert.throws(() => a.pipeline.take(), { name: 'AbortError' })
  b.confirm()
  b.gate.final(text)
  assert.ok(b.pipeline.admit(text))
  b.pipeline.take()
  a.gate.close()
  b.gate.close()
})

test('授权在最后一次准入前变化，转为工作区处理且不承接旧派发', async () => {
  const f = fixture()
  f.confirm()
  f.gate.final(text)
  assert.equal(f.gate.admit(), true)
  f.revoke()
  const result = await arbitrate({
    ...f,
    recognize: async () => assert.fail('不能再次识别'),
    realtime: async () => ({ text: '旧候选', transcript: text, audio: Buffer.alloc(2), mime: 'audio/wav' }),
  })
  assert.equal(result.routing.trigger, 'transcript')
  assert.equal(result.routing.guidance?.status, 'fallback')
  assert.equal(result.dispatch, undefined)
  assert.equal(result.output, 'workspace')
  assert.equal(result.routing.primary, 'realtime')
  assert.deepEqual(
    result.routing.candidates.map((c) => c.status),
    ['skipped', 'transcribed'],
  )
  assert.ok(!('reply' in result))
  f.gate.close()
})

test('人工接管只接收转写，不获取生成、工具或播放权', async () => {
  const f = fixture()
  f.gate.close()
  f.session.status = 'human'
  const result = await arbitrate({
    ...f,
    pipeline: undefined,
    recognize: async () => text,
    realtime: async () => assert.fail(),
  })
  assert.equal(result.reason, 'human')
  assert.equal(result.routing.playback, 'operator')
  assert.equal(result.routing.trigger, 'operator')
  const pipeline = voicePipeline(f.device, f.state, f.session, f.signal, {})
  assert.equal(pipeline.initial, Stage.Transcribe)
  assert.throws(() => pipeline.push(Frame.Native))
  assert.throws(() => pipeline.push(Frame.Final))
})

test('级联预览 · 远程 ASR、忙碌的本机 ASR、预测禁用均不构造额外 WAV', async (t) => {
  const f = fixture()
  f.gate.close()
  const old = process.env.SERVICECAT_SIM_PREVIEW_MS
  t.after(() => {
    if (old === undefined) delete process.env.SERVICECAT_SIM_PREVIEW_MS
    else process.env.SERVICECAT_SIM_PREVIEW_MS = old
  })
  process.env.SERVICECAT_SIM_PREVIEW_MS = '600'
  f.device.engine = 'cascade'
  let snapshots = 0,
    admissions = 0
  for (const baseUrl of ['https://asr.example.org', 'http://127.0.0.1:3300', 'http://localhost:3300']) {
    if (baseUrl.includes('localhost')) f.state.policy.allowPredict = false
    const ctx = {
      d: f.device,
      plan: voicePlan(f.device),
      store: { state: f.state },
      session: f.session,
      runtime: {},
      gateway: { resolve: () => ({ config: { baseUrl } }) },
      schedule: async (_: string, partial: boolean) => {
        assert.ok(partial)
        admissions++
      },
    } as unknown as CallContext
    const asr = voiceRecognition(ctx, () => assert.fail())
    const candidate = asr.preview(
      () => {
        snapshots++
        return Buffer.alloc(4)
      },
      'id',
      f.signal,
    )
    await Promise.resolve()
    candidate?.close()
  }
  assert.equal(admissions, 1)
  assert.equal(snapshots, 0)
})

test('长数字逐字到达限制预判工作量，终稿仍可单独判断', () => {
  const f = fixture()
  f.gate.close()
  let partial = 0,
    final = 0
  const pipe = voicePipeline(f.device, f.state, f.session, f.signal, {
    guide(_s, _t, early) {
      if (early) partial++
      else final++
      return undefined
    },
  })
  for (let i = 1; i < 240; i++) pipe.gate!.preview!('1'.repeat(i))
  assert.equal(partial, 16)
  assert.equal(pipe.gate!(text), false)
  assert.equal(final, 1)
  assert.throws(() => pipe.redirect('取消订单'))
  pipe.redirect(text)
  pipe.take()
})
