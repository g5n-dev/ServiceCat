import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { voicePlan, type SimDevice } from '../sim.ts'
import type { Session } from '../shared.ts'
import { seed } from '../server/seed.ts'
import { arbitrate } from '../server/simArbitration.ts'
import { voiceEngines } from '../server/voiceEngines.ts'
import { voicePipeline } from '../server/voicePipeline.ts'
import { realtimeGate } from '../server/realtimeGate.ts'
import type { RealtimeRedirect, RealtimeReply } from '../server/realtime.ts'
import { loadBindings } from '../server/simProtocol.ts'
import { environment } from './httpFixture.ts'

function clock(t: TestContext) {
  let now = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => now)
  return (ms: number) => {
    now += ms
    t.mock.timers.tick(ms)
  }
}

const order = '查订单 SC20260519'
const answer = (transcript: string) => ({
  transcript,
  text: '答复',
  mime: 'audio/wav',
  audio: Buffer.alloc(2),
})

function fixture(config: Partial<SimDevice> = {}) {
  const state = seed(false)
  const session: Session = {
    id: 's',
    name: '来电',
    channel: 'sim',
    status: 'active',
    agentId: state.agents[0].id,
    messages: [],
    intents: [],
    createdAt: 1,
    updatedAt: 1,
  }
  state.sessions = [session]
  const device: SimDevice = {
    id: 'phone',
    status: 'connected',
    agentId: session.agentId,
    ready: true,
    engine: 'parallel',
    provider: 'openai',
    canDial: false,
    rxBytes: 0,
    txBytes: 0,
    hybridBudgetMs: 400,
    ...config,
  }
  return { state, session, device, signal: new AbortController().signal, endpoint: 0 }
}

test('终端预算 · 仅部署配置可设，零预算的级联候选无需实时模型', async (t) => {
  for (const key of ['SERVICECAT_SIM_DEVICES', 'SERVICECAT_REALTIME_KEY']) {
    const previous = process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  delete process.env.SERVICECAT_REALTIME_KEY
  const device = {
    tenant: 'default',
    id: 'phone',
    agentId: 'mia',
    token: 'a'.repeat(40),
    primary: 'cascade',
    greetingCandidate: true,
    allowedEngines: ['cascade', 'parallel'],
  }
  for (const hybridBudgetMs of [-1, 1501, 12.5, '0', null]) {
    process.env.SERVICECAT_SIM_DEVICES = JSON.stringify([{ ...device, hybridBudgetMs }])
    assert.throws(() => loadBindings('default'), /配置无效/)
  }
  process.env.SERVICECAT_SIM_DEVICES = JSON.stringify([
    { ...device, hybridBudgetMs: 0 },
    { ...device, id: 'second', token: 'b'.repeat(40), hybridBudgetMs: 1500 },
  ])
  const { admin } = await environment(t)
  for (const kind of ['asr', 'tts']) {
    await admin.call(
      '/models',
      {
        kind,
        name: kind,
        model: kind,
        provider: 'openai',
        baseUrl: 'http://127.0.0.1:1/v1',
        active: true,
      },
      201,
    )
  }
  const { devices } = (await admin.call('/sim')) as { devices: SimDevice[] }
  assert.deepEqual(
    devices.map((d) => [d.id, d.hybridBudgetMs, d.ready]),
    [
      ['phone', 0, true],
      ['second', 1500, false],
    ],
  )
  const update = { action: 'configure', engine: 'cascade', arbitrationMs: 200 }
  await admin.call('/sim/phone', { ...update, hybridBudgetMs: 1 }, 400)
  assert.equal((await admin.call('/sim/phone', update)).hybridBudgetMs, 0)
})

test('问候候选 · 关闭预算或排队已经耗尽预算时仅识别一次，不再外发', async (t) => {
  const advance = clock(t)
  for (const budget of [0, 400]) {
    advance(budget)
    let reads = 0
    const result = await arbitrate({
      ...fixture({ hybridBudgetMs: budget }),
      recognize: async () => {
        reads++
        return '你好'
      },
      realtime: async () => assert.fail('不能启动候选'),
    })
    assert.equal(reads, 1)
    assert.equal(result.output, 'workspace')
    assert.equal(result.routing.candidates[1].status, 'skipped')
  }
})

test('问候候选 · 业务终稿立即取消后备，ASR 失败不能用候选猜测', async (t) => {
  clock(t)
  for (const fail of [false, true]) {
    let cancelled = false
    const task = arbitrate({
      ...fixture(),
      recognize: async () => {
        if (fail) throw Error('ASR error')
        return '你好，我要退款'
      },
      realtime: async (signal) => {
        signal.addEventListener('abort', () => {
          cancelled = true
        })
        return fail ? answer('你好') : new Promise<never>(() => {})
      },
    })
    if (fail) await assert.rejects(task, /ASR error/)
    else {
      const result = await task
      assert.equal(result.reason, 'policy')
      assert.equal(result.text, '你好，我要退款')
    }
    assert.equal(cancelled, true)
  }
})

test('问候候选 · 判尾后排队和识别计入同一预算，也保留更短的仲裁窗口', async (t) => {
  const advance = clock(t)
  for (const [arbitrationMs, expected] of [
    [350, 50],
    [15, 15],
  ]) {
    const endpoint = performance.now()
    advance(100)
    let cancelled = false
    const task = arbitrate({
      ...fixture({ arbitrationMs }),
      endpoint,
      recognize: async () => {
        advance(250)
        return '你好'
      },
      realtime: (signal) => {
        signal.addEventListener('abort', () => {
          cancelled = true
        })
        return new Promise<never>(() => {})
      },
    })
    await setImmediate()
    advance(expected - 1)
    await setImmediate()
    assert.equal(cancelled, false)
    advance(1)
    const result = await task
    assert.equal(cancelled, true)
    assert.equal(result.reason, 'timeout')
    assert.equal(result.routing.candidates[1].status, 'timeout')
  }
})

test('问候候选 · 慢识别期间按期取消原生音频，不丢弃稍后的正式输入', async (t) => {
  const advance = clock(t)
  let cancelled = false
  let finish!: (text: string) => void
  const task = arbitrate({
    ...fixture(),
    recognize: () =>
      new Promise<string>((resolve) => {
        finish = resolve
      }),
    realtime: (signal) => {
      signal.addEventListener('abort', () => {
        cancelled = true
      })
      return new Promise<never>(() => {})
    },
  })
  advance(400)
  assert.equal(cancelled, true)
  finish(order)
  const result = await task
  assert.equal(result.text, order)
  assert.equal(result.reason, 'policy')
})

// Match the incremental adapter: open the gate at onset, bind the budget
// at the endpoint, expose no candidate to the arbiter before wire admission.
function controlled(mode: 'intent' | 'guided', hybridBudgetMs: number | undefined) {
  const request = fixture({ engine: 'realtime', realtimeRouting: mode, hybridBudgetMs })
  const { device, state, session, signal } = request
  const received: string[] = []
  const pipeline = voicePipeline(device, state, session, signal, {
    onTranscript: (text) => received.push(text),
    guide: (_, text) =>
      text === order
        ? { instructions: '状态已核实', current: () => true, steps: ['intent', 'order'] }
        : undefined,
  })
  let approved = '',
    transcript = ''
  const counts = { creates: 0, discards: 0 }
  let reply!: (v: RealtimeReply | RealtimeRedirect) => void
  const response = new Promise<RealtimeReply | RealtimeRedirect>((resolve) => {
    reply = resolve
  })
  const wire = realtimeGate(pipeline.gate!, 'base', {
    update: (instructions) => {
      approved = instructions
    },
    create: () => {
      counts.creates++
    },
    discard() {
      counts.discards++
      if (transcript) reply({ redirect: true, transcript })
    },
  })
  const result = arbitrate({
    ...request,
    pipeline,
    recognize: async () => assert.fail('实时终稿不能再次识别'),
    realtime: () => response,
  })
  wire.commit()
  return {
    wire,
    result,
    counts,
    received,
    final(text: string) {
      transcript = text
      wire.final(text)
    },
    confirm() {
      if (approved) wire.updated(approved)
    },
    deliver() {
      if (wire.admit()) reply(answer(transcript))
    },
  }
}

test('受控实时 · 零预算只转交终稿，复杂业务不等待候选', async (t) => {
  clock(t)
  for (const mode of ['intent', 'guided'] as const)
    for (const budget of [0, 400]) {
      const f = controlled(mode, budget)
      const text = budget ? '你好，我要退款' : mode === 'guided' ? order : '你好'
      f.wire.delta(text)
      f.final(text)
      f.confirm()
      const result = await f.result
      assert.equal(result.routing.trigger, 'transcript')
      assert.equal(result.reason, 'intent')
      assert.equal(result.text, text)
      assert.deepEqual(f.received, [text])
      assert.equal(f.counts.creates, 0)
    }
})

test('受控实时 · 判尾同步发送的预判引导立即计时，排队完成不能续期', async (t) => {
  const advance = clock(t)
  const request = fixture({ engine: 'realtime', realtimeRouting: 'guided' })
  const { device, state, session, signal } = request
  const pipeline = voicePipeline(device, state, session, signal, {
    guide: () => ({ instructions: '物流状态已核实', current: () => true, steps: ['intent', 'order'] }),
  })
  const events: string[] = []
  const wire = realtimeGate(pipeline.gate!, 'base', {
    update: () => events.push('update'),
    create: () => events.push('create'),
    discard: () => events.push('discard'),
  })
  wire.delta(order)
  advance(3000)
  assert.deepEqual(events, [])
  pipeline.endpoint(performance.now())
  wire.commit()
  advance(220)
  pipeline.endpoint(performance.now())
  wire.updated('base\n物流状态已核实')
  advance(179)
  assert.deepEqual(events, ['update', 'create'])
  advance(1)
  assert.deepEqual(events, ['update', 'create', 'discard'])
  assert.equal(wire.admit(), false)
  wire.close()
})

test('受控实时 · 引导确认与可交付音频共用截止时刻，超期只移交原终稿', async (t) => {
  const advance = clock(t)
  for (const phase of ['intent', 'confirmation', 'audio']) {
    const mode = phase === 'intent' ? 'intent' : 'guided'
    const f = controlled(mode, performance.now() + 400)
    const text = mode === 'intent' ? '你好' : order
    advance(250)
    f.final(text)
    if (phase !== 'confirmation') f.confirm()
    advance(149)
    assert.equal(f.counts.discards, 0)
    advance(1)
    f.confirm()
    f.deliver()
    const result = await f.result
    assert.equal(result.reason, 'timeout')
    assert.equal(result.text, text)
    assert.equal(result.routing.trigger, 'transcript')
    assert.equal(result.routing.candidates[1].status, 'transcribed')
    assert.equal(result.dispatch, undefined)
    assert.equal(f.counts.creates, phase === 'confirmation' ? 0 : 1)
    assert.deepEqual(f.received, [text])
    if (mode === 'guided') assert.equal(result.routing.guidance?.status, 'fallback')
  }
})

test('受控实时 · 预算到期只能丢弃临时稿，等完整终稿才能转工作区', async (t) => {
  const advance = clock(t)
  const f = controlled('guided', 400)
  f.wire.delta(order)
  f.confirm()
  advance(450)
  assert.equal(f.counts.discards, 1)
  assert.deepEqual(f.received, [])
  f.final('查订单 SC20260519，另外要退款')
  const result = await f.result
  assert.equal(result.text, '查订单 SC20260519，另外要退款')
  assert.equal(result.output, 'workspace')
  assert.deepEqual(f.received, [result.text])
})

test('受控实时 · 允许首包后不再因预算到期替换回复，未配置时保持原时序', async (t) => {
  const advance = clock(t)
  for (const budget of [400, undefined]) {
    const f = controlled('guided', budget)
    f.final(order)
    f.confirm()
    advance(budget === undefined ? 1700 : 399)
    f.deliver()
    const result = await f.result
    assert.equal(result.output, 'native')
    assert.equal(result.routing.guidance?.status, 'applied')
    advance(1000)
    assert.equal(f.counts.discards, 0)
    assert.equal(f.counts.creates, 1)
    f.wire.close()
  }
})

test('纯级联与直通的默认语义独立于混合预算', async () => {
  for (const engine of ['cascade', 'realtime'] as const) {
    const result = await arbitrate({
      ...fixture({ engine, hybridBudgetMs: 0 }),
      recognize: async () => (engine === 'cascade' ? order : assert.fail()),
      realtime: async () => (engine === 'realtime' ? answer(order) : assert.fail()),
    })
    assert.equal(result.reason, 'configured')
    assert.equal(result.output, engine === 'cascade' ? 'workspace' : 'native')
  }
})

test('终端实时上行 · 已上传音频的首包超时，取消生成并只交付同一条终稿', { timeout: 5000 }, async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const overrides = {
    SERVICECAT_REALTIME_URL: 'ws://127.0.0.1:' + address.port + '/realtime?model=gpt-realtime',
    SERVICECAT_REALTIME_KEY: 'local-test',
    SERVICECAT_REALTIME_INCREMENTAL: '1',
  }
  for (const [key, value] of Object.entries(overrides)) {
    const original = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
  }
  t.after(() => {
    for (const peer of server.clients) peer.terminate()
    server.close()
  })
  const advance = clock(t)
  const { device, session, state, signal } = fixture({ engine: 'realtime', realtimeRouting: 'intent' })
  const engines = voiceEngines(
    {
      d: device,
      plan: voicePlan(device),
      session,
      store: { state },
      runtime: {},
      pcm24: true,
    } as unknown as Parameters<typeof voiceEngines>[0],
    signal,
  )
  const messages: string[] = []
  server.on('connection', (peer) =>
    peer.on('message', (data) => {
      const { type } = JSON.parse(String(data))
      messages.push(type)
      if (type === 'session.update') peer.send(JSON.stringify({ type: 'session.updated' }))
      if (type === 'input_audio_buffer.commit')
        peer.send(
          JSON.stringify({
            type: 'conversation.item.input_audio_transcription.completed',
            transcript: '你好',
          }),
        )
      if (type === 'response.create') server.emit('created')
      if (type === 'response.cancel') {
        peer.send(JSON.stringify({ type: 'response.cancelled' }))
        server.emit('cancelled')
      }
    }),
  )
  const input = engines.open(signal, true)!
  input.push(Buffer.alloc(640))
  advance(2000)
  const endpoint = performance.now()
  input.finish()
  advance(200)
  const pending = engines.run(input, 's1', endpoint, signal, undefined, input.receipt)
  await once(server, 'created')
  advance(199)
  assert.equal(messages.includes('response.cancel'), false)
  const cancelled = once(server, 'cancelled')
  advance(1)
  const result = await pending
  await cancelled
  assert.equal(result.output, 'workspace')
  assert.equal(result.reason, 'timeout')
  assert.equal(result.text, '你好')
  assert.equal(result.routing.input, 'realtime')
  assert.equal(result.routing.candidates[0].requested, false)
  assert.deepEqual(
    messages.filter((type) => type.startsWith('response.')),
    ['response.create', 'response.cancel'],
  )
  assert.equal(messages.filter((type) => type === 'input_audio_buffer.commit').length, 1)
})
