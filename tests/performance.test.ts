import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createOtel } from '../server/otel.ts'
import { createSampler } from '../server/performance.ts'
import { environment } from './httpFixture.ts'
import type { EventRecord, Message, Session, Task } from '../shared.ts'
import { turnsInSample, type PerformanceReport } from '../performanceSamples.ts'

const traffic = () => ({
  calls: 2,
  flowCalls: 1,
  pendingBytes: 2048,
  peakBytes: 8192,
  droppedFrames: 2,
  rxBytes: 640,
  txBytes: 1024,
})
function event(type: string, data: Record<string, unknown>): EventRecord {
  return {
    id: 'internal-id',
    traceId: 'private-trace',
    tenantId: 'confidential',
    time: Date.now(),
    sessionId: 'private-session',
    type,
    version: 1,
    data,
  }
}
test('周期采样保留零值和长尾，排除沙盒并限制分位数样本及历史长度', (t) => {
  const s = createSampler(true, traffic)
  t.after(() => s.close())
  s.committed(
    [
      event('sim.downlink', { latencyMs: 0 }),
      event('sim.downlink', { latencyMs: 92 }),
      event('sim.downlink', { latencyMs: 999, sandbox: true }),
      event('sim.downlink', { latencyMs: -1 }),
      event('sim.interrupted', { waitMs: 2, stopMs: 1 }),
      event('model.completed', { routeDisposition: 'discarded', durationMs: 35 }),
      event('model.arbitrated', { durationMs: 45 }),
      event('model.completed', { durationMs: 87 }),
      event('voice.failed', {}),
    ],
    0.6,
  )
  for (let i = 0; i < 1200; i++) s.http(i)
  s.sample()
  const sample = s.read(true).samples[0]
  assert.deepEqual(sample.values.tvoice, { p50: 0, p95: 92, max: 92, count: 2, approximate: false })
  assert.equal(sample.values.http?.approximate, true)
  assert.equal(sample.values.http?.max, 1199)
  assert.equal(sample.values.http?.count, 1200)
  assert.equal(sample.values.localStop?.p95, 1)
  assert.equal(sample.values.model?.count, 1)
  assert.equal(sample.values.model?.p50, 87)
  assert.equal(sample.interruptions, 1)
  assert.equal(sample.failures, 1)
  assert.ok(sample.process!.rssBytes > 0)
  assert.equal('process' in s.read().samples[0], false)
  for (let i = 0; i < 121; i++) s.sample()
  assert.equal(s.read().samples.length, 120)
  assert.equal(s.read().samples[0].values.tvoice, undefined)
})
test('工作区性能接口按周期采集业务事件，坐席和客户无权读取，运营不见进程信息', async (t) => {
  const saved = process.env.SERVICECAT_SAMPLE_INTERVAL_MS
  process.env.SERVICECAT_SAMPLE_INTERVAL_MS = '1000'
  t.after(() => {
    if (saved === undefined) delete process.env.SERVICECAT_SAMPLE_INTERVAL_MS
    else process.env.SERVICECAT_SAMPLE_INTERVAL_MS = saved
  })
  const { admin, guest, account } = await environment(t)
  const operator = await account('operator'),
    seat = await account('agent')
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 SC20260519' })
  await guest.call('/performance', undefined, 403)
  await seat.call('/performance', undefined, 403)
  await delay(1150)
  const report: PerformanceReport = await admin.call('/performance')
  assert.equal(report.intervalMs, 1000)
  assert.ok(report.samples.some((s) => s.values.planning && s.process))
  assert.ok(report.samples.some((s) => s.values.tool))
  assert.equal(JSON.stringify(report).includes('SC20260519'), false)
  const restricted: PerformanceReport = await operator.call('/performance')
  assert.ok(restricted.samples.every((s) => !s.process))
})
async function collector(t: TestContext, traceStatus = 200) {
  const posts: { url: string; body: string }[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const data of req) chunks.push(data)
    posts.push({ url: req.url!, body: Buffer.concat(chunks).toString() })
    if (req.url === '/v1/traces') res.statusCode = traceStatus
    res.setHeader('content-type', 'application/json')
    res.end('{}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port
  type WireSpan = {
    name: string
    traceId: string
    spanId: string
    parentSpanId?: string
    startTimeUnixNano: string
    endTimeUnixNano: string
  }
  const spans = (): WireSpan[] =>
    posts
      .filter((p) => p.url === '/v1/traces')
      .flatMap((p) =>
        JSON.parse(p.body).resourceSpans.flatMap((x: { scopeSpans: { spans: WireSpan[] }[] }) =>
          x.scopeSpans.flatMap((sc) => sc.spans),
        ),
      )
  return { url, posts, spans }
}

test(
  '真实 OTLP HTTP 周期导出指标与同链路阶段，敏感字段不外发，采样率零时不导出链路',
  { timeout: 14000 },
  async (t) => {
    const { url, posts, spans: readSpans } = await collector(t)
    assert.throws(() => createOtel('http://example.com', 1000, 1))
    assert.throws(() => createOtel(url, 1000, 1.5))
    for (const ratio of [1, 0]) {
      posts.length = 0
      const exporter = createOtel(url, 1000, ratio)
      const s = createSampler(true, traffic, exporter, 1000)
      try {
        const at = Date.now() - 100
        s.committed(
          [
            {
              ...event('asr.completed', {
                latencyMs: 27,
                queueMs: 2,
                text: 'sensitive-voice',
                audio: 'private-audio',
              }),
              time: at,
            },
            { ...event('planning.ready', { planMs: 4, input: 'tenant-specific-input' }), time: at + 5 },
            { ...event('sim.downlink', { latencyMs: 170 }), time: at + 70 },
            { ...event('sim.downlink', { latencyMs: 18 }), sessionId: 'other-session' },
            { ...event('sim.downlink', { latencyMs: 20 }), tenantId: 'other-tenant' },
          ],
          2,
        )
        s.sample()
        for (let i = 0; i < 45 && !posts.some((r) => r.url === '/v1/metrics'); ++i) await delay(100)
        assert.ok(posts.some((r) => r.url === '/v1/metrics'))
      } finally {
        s.close()
        await exporter.shutdown()
      }
      const all = posts.map((r) => r.body).join('')
      assert.doesNotMatch(
        all,
        /sensitive-voice|private-audio|tenant-specific-input|confidential|private-session|private-trace|other-session|other-tenant/,
      )
      assert.match(all, /servicecat.stage.duration/)
      assert.match(all, /servicecat.voice.transfer/)
      const spans = readSpans()
      if (!ratio) assert.equal(spans.length, 0)
      else {
        assert.ok(spans.some((s) => s.name === 'servicecat.tvoice'))
        assert.ok(spans.some((s) => s.name === 'servicecat.asr'))
        const byName = (name: string) => spans.find((s) => s.name === 'servicecat.' + name)!
        const queue = byName('asrQueue'),
          asr = byName('asr')
        assert.equal(queue.endTimeUnixNano, asr.startTimeUnixNano)
        assert.equal(BigInt(asr.endTimeUnixNano) - BigInt(queue.startTimeUnixNano), 29000000n)
        assert.equal(new Set(spans.map((s) => s.traceId)).size, 3)
        const turn = spans.filter((s) => s.traceId === asr.traceId)
        assert.equal(turn.length, 5)
        const root = turn.find((s) => s.name === 'servicecat.turn')!
        for (const child of turn.filter((s) => s !== root)) {
          assert.equal(child.parentSpanId, root.spanId)
          assert.ok(BigInt(root.startTimeUnixNano) <= BigInt(child.startTimeUnixNano))
          assert.ok(BigInt(root.endTimeUnixNano) >= BigInt(child.endTimeUnixNano))
        }
      }
    }
  },
)

test('OTLP 突发时优先保留轮次，采样不丢计数，共享队列损失仅平台管理员可见', async (t) => {
  const { url, posts, spans } = await collector(t)
  for (const turns of [200, 2000]) {
    posts.length = 0
    const exporter = createOtel(url, 1000, 1)
    const platform = createSampler(true, traffic, exporter)
    const tenant = createSampler(false, traffic, exporter)
    try {
      const time = Date.now() - 16000
      tenant.committed(
        Array.from({ length: 2000 }, (_, i) => ({
          ...event('execution.completed', { durationMs: 1 }),
          time,
          traceId: 'turn-' + Math.floor((i * turns) / 2000),
        })),
        1,
      )
      tenant.sample()
      assert.equal(tenant.read().samples[0].values.tool?.count, 2000)
      for (const restricted of [tenant.read(true), platform.read()]) {
        assert.equal('traceLoss' in restricted, false)
        assert.equal(restricted.exporter, 'active')
      }
      const admin = platform.read(true)
      assert.equal(admin.exporter, 'overloaded')
      assert.ok(admin.traceLoss)
      assert.ok(admin.traceLoss.stages > 0)
      assert.equal(admin.traceLoss.roots > 0, turns > 512)
    } finally {
      tenant.close()
      platform.close()
      await exporter.shutdown()
    }
    const loss = exporter.traceLoss?.()
    assert.ok(loss)
    const sent = spans()
    const roots = sent.filter((s) => s.name === 'servicecat.turn')
    assert.equal(roots.length + loss.roots, turns)
    assert.equal(sent.length - roots.length + loss.stages, 2000)
    assert.equal(loss.failed, 0)
    assert.ok(posts.some((p) => p.url === '/v1/metrics' && p.body.includes('servicecat.trace.losses')))
  }
})

test('OTLP 接收器拒绝已出队的跨度，按失败批次中的跨度计数', async (t) => {
  const { url } = await collector(t, 400)
  const exporter = createOtel(url, 1000, 1)
  exporter.duration('asr', 1, Date.now(), 'turn')
  await exporter.shutdown()
  assert.equal(exporter.status(), 'error')
  assert.deepEqual(exporter.traceLoss?.(), { stages: 0, roots: 0, failed: 2 })
})

test('导出器异常不影响会话提交、本地采样和后续读取', () => {
  const fail = (): never => {
    throw Error('export failed')
  }
  const sampler = createSampler(false, traffic, {
    ratio: 1,
    duration: fail,
    status: fail,
    interval: fail,
    shutdown: async () => {},
  })
  sampler.committed([event('sim.downlink', { latencyMs: 25 })], 1)
  sampler.http(4)
  sampler.sample()
  const data = sampler.read()
  assert.equal(data.exporter, 'error')
  assert.equal(data.samples[0].values.tvoice?.p95, 25)
  assert.equal(data.samples[0].values.http?.p50, 4)
  sampler.close()
})

test('媒体事件独立写入不会反复序列化长会话，重开后事件和会话仍可读取', async (t) => {
  const env = await environment(t)
  const { id } = await env.admin.call('/sessions', { agentId: 'mia' }, 201)
  const s = env.store.getSession(id)!
  s.messages = Array.from({ length: 300 }, (_, i) => ({
    id: 'u' + i,
    createdAt: Date.now(),
    text: 'x'.repeat(1024),
    role: 'user',
  }))
  env.store.commitSession(s, () => env.store.emit('message.received', id, { messageId: 'u299' }))
  let serializations = 0
  Object.defineProperty(s, 'toJSON', {
    configurable: true,
    value() {
      serializations++
      return { ...s }
    },
  })
  for (let i = 0; i < 60; i++) env.store.appendEvent('sim.delivery', id, { turnId: 'u299', waitMs: i })
  assert.equal(serializations, 0)
  await env.reopenWorkspace()
  assert.equal(env.store.getSession(id)?.messages.length, 300)
  assert.equal(
    env.store.state.events.filter((e) => e.type === 'sim.delivery' && e.sessionId === id).length,
    60,
  )
})

test('媒体事件独立提交失败后清理未提交的观察和轨迹，再次追加不重放失败事件', async (t) => {
  const env = await environment(t)
  const { id } = await env.admin.call('/sessions', { agentId: 'mia' }, 201)
  const { store } = env
  const count = store.state.events.length
  const invalid: Record<string, unknown> = { speechId: 'bad' }
  invalid.ref = invalid
  assert.throws(() => store.appendEvent('audio.speech.started', id, invalid))
  const session = store.getSession(id)!
  const failed = randomUUID()
  assert.throws(() => store.recordSpeech(session, 'audio.speech.started', { speechId: failed, invalid }))
  assert.equal(store.state.events.length, count)
  store.appendEvent('sim.delivery', id, { waitMs: 10 })
  assert.equal(store.state.events.length, count + 1)
  // Only committed audio receipts can claim a later message's trace.
  const submit = async (clientMessageId: string) => {
    await env.admin.call('/sessions/' + id + '/messages', { text: '查订单 SC20260519', clientMessageId })
    const receipt = store.state.events.findLast((e) => e.sessionId === id && e.type === 'message.received')
    assert.ok(receipt)
    return receipt.traceId
  }
  assert.notEqual(await submit(failed), failed)
  const accepted = randomUUID()
  store.recordSpeech(session, 'asr.preview', { speechId: accepted })
  assert.equal(await submit(accepted), accepted)
  await env.reopenWorkspace()
  assert.equal(
    env.store.state.events.filter((e) => e.sessionId === id && e.type === 'audio.speech.started').length,
    0,
  )
  assert.equal(
    env.store.state.events.filter((e) => e.sessionId === id && e.type === 'sim.delivery').length,
    1,
  )
})

test('同期轮次保留跨周期 trace、任务和原话归属，跳过无关会话的轮次构建', () => {
  const input = (id: string, createdAt: number): Message => ({ role: 'user', text: id, id, createdAt })
  function session(id: string, ...messages: Message[]): Session {
    return {
      id,
      name: id,
      messages,
      agentId: 'mia',
      channel: 'voice',
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
      intents: [],
    }
  }
  const idle = session('idle', input('old', 1), input('edge', 90), input('later', 101), {
    ...input('copy', 99),
    inherited: true,
  })
  Object.defineProperty(idle, 'intents', {
    get() {
      throw Error('无关会话被构建')
    },
  })
  const active = session('private-session', input('task', 2), input('trace', 3), input('ignored', 4))
  active.intents.push({
    id: 'intent',
    messageId: 'task',
    type: 'order',
    confidence: 1,
    revision: 1,
    status: 'matched',
    entities: {},
    risk: 'low',
    createdAt: 2,
  })
  const task: Task = {
    id: 'late',
    intentId: 'intent',
    sessionId: active.id,
    capabilityId: 'order',
    status: 'completed',
    createdAt: 2,
    updatedAt: 95,
    input: {},
    attempts: 1,
  }
  const state = {
    sessions: [idle, active, session('fresh', input('new', 100))],
    tasks: [task],
    events: [
      { ...event('message.received', { messageId: 'trace' }), time: 3 },
      { ...event('execution.completed', {}), time: 95, taskId: task.id, traceId: 'independent' },
      { ...event('tts.completed', {}), time: 99 },
    ],
  }
  assert.deepEqual(
    turnsInSample(state, { time: 100, elapsedMs: 10 }).map((t) => [t.id, t.ordinal]),
    [
      ['new', 1],
      ['trace', 2],
      ['task', 1],
    ],
  )
  assert.deepEqual(turnsInSample(state, { time: 150, elapsedMs: 10 }), [])
})
