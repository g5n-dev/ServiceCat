import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { WebSocket } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import type { SimDevice } from '../sim.ts'
import { credential } from './httpFixture.ts'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return '127.0.0.1:' + address.port
}

async function connect(t: TestContext, fullStart = false, mode: 'immediate' | 'semantic' = 'immediate') {
  const dataDir = mkdtempSync(join(tmpdir(), 'sc-sim-flow-'))
  const token = randomUUID(),
    password = credential()
  const config = {
    SERVICECAT_SIM_DEVICES: JSON.stringify([
      { id: 'test', token, agentId: 'mia', tenant: 'default', autoAnswer: true },
    ]),
    SERVICECAT_ADMIN_PASSWORD: password,
    SERVICECAT_SIM_PROGRESSIVE: fullStart ? '0' : undefined,
  }
  for (const [key, value] of Object.entries(config)) {
    const prior = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    t.after(() => {
      if (prior === undefined) delete process.env[key]
      else process.env[key] = prior
    })
  }
  let requests = 0
  // Distinguish successive byte ranges without touching a real audio device.
  const payload = Buffer.alloc(16384)
  payload.fill(1, 8192, 10240)
  payload.fill(2, 10240)
  const model = createServer((req, res) => {
    req.resume()
    if (req.url === '/v1/audio/transcriptions') {
      requests++
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ text: '查订单 SC20260519' }))
      return
    }
    assert.equal(req.url, '/v1/audio/speech')
    res.setHeader('Content-Type', 'application/octet-stream')
    res.end(payload)
  })
  const baseUrl = 'http://' + (await listen(model)) + '/v1'
  const service = await createApp({ dataDir, demos: false, detect: false })
  const { state } = service.store
  state.interruption.mode = mode
  for (const kind of ['asr', 'tts'] as const)
    state.models.push({
      id: kind,
      kind,
      name: kind,
      model: kind,
      active: true,
      baseUrl,
      hasKey: false,
      stream: false,
      timeoutMs: 8000,
      provider: 'openai',
      maxTokens: 100,
    })
  const app = createServer(service.app)
  const host = await listen(app)
  const stop = mountVoice(app, service)
  const ws = new WebSocket('ws://' + host + '/api/sim/test/stream', {
    headers: { Authorization: 'Bearer ' + token, 'X-ServiceCat-Media': 'flow-v1' },
  })
  t.after(() => {
    ws.terminate()
    stop()
    for (const server of [model, app]) {
      server.closeAllConnections()
      server.close()
    }
    service.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  let cookie = ''
  async function api(path: string, body?: object) {
    const response = await fetch('http://' + host + '/api' + path, {
      headers: { 'content-type': 'application/json', cookie },
      method: body ? 'POST' : 'GET',
      body: JSON.stringify(body),
    })
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie
    assert.equal(response.status, 200)
    return response.json()
  }
  const device = async (): Promise<SimDevice> => (await api('/sim')).devices[0]
  const messages = on(ws, 'message', { close: ['close'], signal: AbortSignal.timeout(10000) })
  let callId = ''
  async function read(binary: boolean) {
    const item = await messages.next()
    assert.ok(!item.done)
    const [data, isBinary] = item.value
    assert.equal(isBinary, binary)
    return data as Buffer
  }
  async function control(type: string) {
    const packet = JSON.parse(String(await read(false)))
    assert.equal(packet.type, type)
    if (callId) assert.equal(packet.callId, callId)
    return packet
  }
  function report(type: string, data: object = {}) {
    ws.send(JSON.stringify({ type, ...(callId && { callId }), ...data }))
  }
  await control('ready')
  report('capabilities', { pause: true })
  report('ring')
  callId = (await control('ringing')).callId
  await control('answer')
  report('connected')
  const { flow } = await control('stream')
  assert.equal(flow.windowBytes, 8192)
  assert.equal(flow.uploadFrames, 16)
  assert.equal(flow.adaptiveUpload, true)
  assert.equal(flow.mode, mode)
  await api('/auth/login', { name: 'admin', password })

  // A four-frame ACK is also an ordering barrier. Unwanted downlink data or
  // stale control frames would arrive before this ACK on the same socket.
  let uploaded = 0
  async function frames(loud = false, priorStop?: string) {
    for (let i = 0; i < 4; i++) ws.send(Buffer.alloc(640, loud ? 17 : 0))
    if (priorStop) assert.equal((await control('stop')).clipId, priorStop)
    uploaded += 4
    assert.equal((await control('captured')).frames, uploaded)
  }
  async function utterance(priorStop?: string) {
    await frames(true, priorStop)
    for (let i = 0; i < 6; i++) await frames()
  }
  async function bytes(at: number, size: number) {
    const end = at + size
    while (at < end) {
      const part = await read(true)
      assert.ok(part.length > 0 && part.length <= 2048 && at + part.length <= end)
      assert.deepEqual(part, payload.subarray(at, at + part.length))
      at += part.length
    }
  }
  async function start(priorStop?: string) {
    await utterance(priorStop)
    const { clipId } = await control('play')
    await bytes(0, fullStart ? flow.windowBytes : 2048)
    return clipId as string
  }
  // Return exact cumulative credits after each frame, just as the gateway
  // does after its downstream write. Keep the last ACK under test control.
  async function drain(clipId: string) {
    let at = 2048
    while (at < payload.length) {
      report('consumed', { clipId, bytes: at })
      const part = await read(true)
      assert.ok(part.length > 0 && part.length <= 2048)
      assert.deepEqual(part, payload.subarray(at, at + part.length))
      at += part.length
    }
  }
  return {
    // SQLite resolves symlinks such as macOS /var -> /private/var in location().
    database: realpathSync(join(dataDir, 'studio.sqlite')),
    drain,
    state,
    store: service.store,
    traffic: service.sim.traffic,
    api,
    device,
    ws,
    report,
    control,
    frames,
    utterance,
    bytes,
    start,
    requests: () => requests,
  }
}

test('SIM · 关闭渐进启动后按 8 KiB 起步，累计回执精确归还，停读时上行和控制继续工作', async (t) => {
  const call = await connect(t, true)
  const clipId = await call.start()
  await call.frames()
  assert.equal((await call.device()).txBytes, 8192)
  const ack = (bytes: number) => call.report('consumed', { clipId, bytes })
  ack(2048)
  await call.bytes(8192, 2048)
  ack(2048)
  ack(1024)
  await call.frames()
  const blocked = await call.device()
  assert.equal(blocked.txBytes, 10240)
  assert.equal(blocked.flow?.pendingBytes, 8192)
  const point = call.traffic()
  assert.equal(point.pendingBytes, 8192)
  assert.equal(point.peakBytes, 8192)
  assert.equal(point.flowCalls, 1)
  assert.equal(point.calls, 1)
  const next = call.traffic()
  assert.equal(next.pendingBytes, 8192)
  assert.equal(next.rxBytes, 0)
  assert.equal(next.txBytes, 0)
  ack(8192)
  await call.bytes(10240, 6144)
  assert.equal((await call.control('playEnd')).bytes, 16384)
  ack(16384)
  call.report('played', { clipId })
  await call.frames()
  const completed = await call.device()
  assert.equal(completed.flow?.pendingBytes, 0)
  assert.equal(completed.flow?.peakBytes, 8192)
  assert.equal(completed.txBytes, 16384)
  const delivery = call.state.events.find((e) => e.type === 'sim.delivery')?.data
  assert.equal(delivery?.clipId, clipId)
  assert.equal(delivery?.consumedBytes, 16384)
})

test('SIM · 上行缺帧丢弃残句，静音恢复后只派发下一条完整请求', async (t) => {
  const call = await connect(t)
  await call.frames(true)
  call.report('gap', { dropped: 19 })
  await call.utterance()
  assert.equal((await call.device()).flow?.droppedFrames, 19)
  assert.equal(call.requests(), 0)
  assert.equal(call.state.tasks.length, 0)
  const clipId = await call.start()
  assert.equal(call.requests(), 1)
  assert.equal(call.state.tasks.filter((x) => x.capabilityId === 'order.query').length, 1)
  call.report('barge', { clipId, stopMs: 9 })
  assert.equal((await call.control('stop')).clipId, clipId)
  await call.frames()
  const device = await call.device()
  assert.equal(device.flow?.pendingBytes, 0)
  assert.equal(device.flow?.stops, 1)
  assert.equal(device.flow?.stopMs, 9)
})

for (const [mode, command] of [
  ['immediate', 'stop'],
  ['semantic', 'hold'],
] as const) {
  test(`SIM · ${mode} 在落盘前发出 ${command}，语音起点与关联观察按序持久化一次`, async (t) => {
    const call = await connect(t, false, mode)
    const clipId = await call.start()
    await call.frames()
    const sent = t.mock.method(WebSocket.prototype, 'send')
    const exec = DatabaseSync.prototype.exec
    const commandsAtBegin: string[][] = []
    t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (sql === 'BEGIN IMMEDIATE' && this.location() === call.database)
        commandsAtBegin.push(
          sent.mock.calls.flatMap(({ arguments: [data] }) =>
            typeof data === 'string' ? [JSON.parse(data).type] : [],
          ),
        )
      return exec.call(this, sql)
    })
    const commits: string[][] = []
    call.store.commitListeners.add((rows) => commits.push(rows.map((e) => e.type)))
    const before = call.state.events.length
    for (let i = 0; i < 4; i++) call.ws.send(Buffer.alloc(640, 17))
    assert.equal((await call.control(command)).clipId, clipId)
    await call.control('captured')
    assert.deepEqual(commandsAtBegin, [[command]])
    const types = ['audio.speech.started']
    if (mode === 'immediate') types.push('sim.interrupted')
    assert.deepEqual(commits, [types])
    const events = call.state.events.slice(before)
    assert.equal(events[0].traceId, events[0].data.speechId)
    if (mode === 'immediate') {
      assert.equal(events[1].data.clipId, clipId)
      assert.equal(events[1].traceId, call.state.events.find((e) => e.type === 'message.received')!.traceId)
      assert.notEqual(events[1].traceId, events[0].traceId)
    }
    const db = new DatabaseSync(call.database, { readOnly: true })
    try {
      const rows = db.prepare('SELECT body FROM events ORDER BY rowid DESC LIMIT ?').all(types.length)
      assert.deepEqual(
        rows.reverse().map((r) => String(r.body)),
        events.map((e) => JSON.stringify(e)),
      )
    } finally {
      db.close()
    }
  })
}

test('SIM · 中断事件落盘失败时，同一笔语音起点和中断一起回滚，断开后也不会重放', async (t) => {
  const call = await connect(t)
  await call.start()
  await call.frames()
  const db = new DatabaseSync(call.database)
  try {
    db.exec(`CREATE TRIGGER fail_interrupt BEFORE INSERT ON events
      WHEN json_extract(NEW.body, '$.type') = 'sim.interrupted'
      BEGIN SELECT RAISE(ABORT, 'reject interruption'); END`)
    const prior = call.state.events.filter((e) => e.type === 'audio.speech.started')
    const closed = once(call.ws, 'close', { signal: AbortSignal.timeout(3000) })
    for (let i = 0; i < 4; i++) call.ws.send(Buffer.alloc(640, 17))
    await closed
    assert.equal(call.state.sessions[0].status, 'ended')
    const types = ['audio.speech.started', 'sim.interrupted']
    assert.deepEqual(
      call.state.events.filter((e) => types.includes(e.type)),
      prior,
    )
    const saved = db
      .prepare("SELECT id FROM events WHERE json_extract(body, '$.type') IN (?,?)")
      .all(...types)
    assert.deepEqual(
      saved.map((row) => row.id),
      prior.map((e) => e.id),
    )
  } finally {
    db.close()
  }
})

test('SIM · 云端先停播时迟到的本地打断仅补记原轮次，不释放或中断新片段', async (t) => {
  const call = await connect(t)
  const old = await call.start()
  const turn = call.state.sessions[0].messages[0].id
  const current = await call.start(old)
  assert.notEqual(current, old)
  call.report('barge', { clipId: old, stopMs: 7 })
  call.report('barge', { clipId: old, stopMs: 88 })
  call.report('consumed', { clipId: old, bytes: 2048 })
  call.report('played', { clipId: old })
  await call.frames()
  const pending = await call.device()
  assert.equal(pending.flow?.stops, 1)
  assert.equal(pending.flow?.pendingBytes, 2048)
  await call.drain(current)
  assert.equal((await call.control('playEnd')).clipId, current)
  const late = call.state.events.filter((e) => e.type === 'sim.local_stop')
  assert.equal(late.length, 1)
  assert.equal(late[0].data.turnId, turn)
  assert.equal(late[0].data.clipId, old)
  assert.equal(late[0].data.stopMs, 7)
  const source = call.state.events.find((e) => e.type === 'message.received' && e.data.messageId === turn)!
  assert.equal(late[0].traceId, source.traceId)
})

test(
  'SIM · 手动打断释放堵塞窗口，接管后同轮坐席回复不被过滤或被重复接管误停',
  { timeout: 10000 },
  async (t) => {
    const call = await connect(t)
    const session = call.state.sessions[0]
    const path = '/sessions/' + session.id
    const first = await call.start()
    await call.api(path + '/interrupt', {})
    assert.equal((await call.control('stop')).clipId, first)
    call.report('consumed', { clipId: first, bytes: 2048 })
    call.report('played', { clipId: first })
    await call.frames()
    assert.equal((await call.device()).flow?.pendingBytes, 0)

    // Take over during generation, before either a message or a clip can be delivered.
    const base = { x: 0, y: 0, label: '' }
    call.state.agents.find((agent) => agent.id === session.agentId)!.flowId = 'waiting'
    call.state.flows.push({
      id: 'waiting',
      name: '等待',
      enabled: true,
      nodes: [
        { ...base, id: 'start', type: 'trigger', value: 'order.query' },
        { ...base, id: 'wait', type: 'wait', value: '2500' },
        { ...base, id: 'reply', type: 'reply', value: '自动回复' },
      ],
      edges: [
        { id: '1', source: 'start', target: 'wait' },
        { id: '2', source: 'wait', target: 'reply' },
      ],
    })
    const accepted = new Promise<void>((resolve) => {
      const observe = () => {
        if (!session.pendingReply) return
        call.store.commitListeners.delete(observe)
        resolve()
      }
      call.store.commitListeners.add(observe)
    })
    await call.utterance()
    await accepted
    const turn = session.pendingReply!.turnId
    await call.api(path + '/takeover', {})
    assert.equal(session.messages.find((m) => m.id === turn)?.caseInfo?.interrupted, true)
    await call.api(path + '/messages', { text: '坐席接管' })
    assert.equal(session.messages.at(-1)?.turnId, turn)
    const { clipId } = await call.control('play')
    await call.bytes(0, 2048)
    await call.api(path + '/takeover', {})
    await call.frames()
    assert.equal((await call.device()).flow?.pendingBytes, 2048)
    await call.api(path + '/interrupt', {})
    assert.equal((await call.control('stop')).clipId, clipId)
    assert.equal((await call.device()).flow?.stops, 2)
  },
)

test('SIM · 越过已发送范围的确认导致协议断开，释放在途任务与监听器', async (t) => {
  const call = await connect(t)
  const clipId = await call.start()
  const closed = once(call.ws, 'close', { signal: AbortSignal.timeout(3000) })
  call.report('consumed', { clipId, bytes: 2049 })
  await closed
  const device = await call.device()
  assert.equal(device.status, 'offline')
  assert.equal(device.disconnectReason, 'protocol')
  assert.equal(device.flow, undefined)
  assert.equal(call.store.listeners.size, 0)
  assert.equal(call.store.speechListeners.size, 0)
  assert.equal(call.traffic().calls, 0)
  assert.equal(call.state.sessions[0].status, 'ended')
  assert.equal(call.state.events.find((e) => e.type === 'sim.ended')?.data.txBytes, 2048)
})

test('SIM · 通话中热更新打断策略，关闭即时模式后新起话不再触发停播', async (t) => {
  const call = await connect(t)
  const clipId = await call.start()
  await call.api('/interruption', { ...call.state.interruption, mode: 'off', attackMs: 80, threshold: 0.018 })
  const { flow } = await call.control('flow')
  assert.equal(flow.mode, 'off')
  assert.equal(flow.threshold, 0.018)
  assert.equal(flow.attackMs, 80)
  await call.frames(true)
  const device = await call.device()
  assert.equal(device.flow?.stops, 0)
  assert.equal(device.flow?.pendingBytes, 2048)
  await call.drain(clipId)
  await call.control('playEnd')
})

test('SIM · 回退至满窗启动时慢消费仍减半，重复 ACK 不会扩大窗口', async (t) => {
  const call = await connect(t, true)
  const clipId = await call.start()
  call.report('uplink', { frames: 6 })
  await new Promise((resolve) => setTimeout(resolve, 265))
  call.report('consumed', { clipId, bytes: 8192 })
  call.report('consumed', { clipId, bytes: 8192 })
  await call.bytes(8192, 4096)
  await call.frames()
  const flow = (await call.device()).flow!
  assert.equal(flow.uploadTarget, 6)
  assert.equal(flow.targetBytes, 4096)
  assert.equal(flow.adjustments, 1)
  assert.equal(flow.pendingBytes, 4096)
  assert.ok(flow.ackMs! >= 240)
})

test('SIM · 未消费完末段时的 played 回执不能清空积压或伪造成功投递', async (t) => {
  const call = await connect(t)
  const clipId = await call.start()
  await call.drain(clipId)
  await call.control('playEnd')
  const closed = once(call.ws, 'close', { signal: AbortSignal.timeout(1800) })
  call.report('played', { clipId })
  await closed
  assert.equal((await call.device()).disconnectReason, 'protocol')
  assert.ok(!call.state.events.some((e) => e.type === 'sim.delivery'))
})

test('SIM · 片段独立地小窗起步，快确认逐步放大，打断后立刻回到初始额度', async (t) => {
  const call = await connect(t)
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  assert.equal((await call.device()).flow?.targetBytes, 2048)
  const clipId = await call.start()
  await call.frames()
  const initial = (await call.device()).flow!
  assert.equal(initial.pendingBytes, 2048)
  assert.equal(initial.windowBytes, 8192)
  assert.equal(initial.adjustments, 0)
  now += 35
  call.report('consumed', { clipId, bytes: 2048 })
  await call.bytes(2048, 3072)
  call.report('consumed', { clipId, bytes: 2048 })
  await call.frames()
  const after = (await call.device()).flow!
  assert.equal(after.targetBytes, 3072)
  assert.equal(after.ackMs, 35)
  assert.equal(after.adjustments, 1)
  now += 50
  call.report('consumed', { clipId, bytes: 5120 })
  await call.bytes(5120, 4096)
  await call.frames()
  const next = await call.start(clipId)
  const first = call.state.events.find((e) => e.type === 'sim.interrupted' && e.data.clipId === clipId)?.data
  assert.equal(first?.initialBytes, 2048)
  assert.equal(first?.targetBytes, 4096)
  assert.equal(first?.adjustments, 2)
  call.report('consumed', { clipId, bytes: 9216 })
  await call.frames()
  const reset = (await call.device()).flow!
  assert.equal(reset.targetBytes, 2048)
  assert.equal(reset.pendingBytes, 2048)
  assert.equal(reset.ackMs, undefined)
  assert.equal(reset.adjustments, 0)
  await call.drain(next)
  await call.control('playEnd')
  call.report('consumed', { clipId: next, bytes: 16384 })
  call.report('played', { clipId: next })
  await call.frames()
  const delivered = call.state.events.find((e) => e.type === 'sim.delivery' && e.data.clipId === next)?.data
  assert.equal(delivered?.initialBytes, 2048)
  assert.equal(delivered?.consumedBytes, 16384)
})

test('SIM · 坐席接听期间开始的原话，即使说到一半恢复自动接待也只转写', { timeout: 10000 }, async (t) => {
  const call = await connect(t)
  const session = call.state.sessions[0]
  const path = '/sessions/' + session.id
  await call.api(path + '/takeover', {})
  await call.frames(true)
  await call.api(path + '/resume', {})
  const received = new Promise<void>((resolve) => {
    const observe = () => {
      if (!session.messages.some((m) => m.role === 'user')) return
      call.store.commitListeners.delete(observe)
      resolve()
    }
    call.store.commitListeners.add(observe)
  })
  for (let i = 0; i < 6; i++) await call.frames()
  await received
  const input = session.messages.find((m) => m.role === 'user')!
  assert.equal(input.text, '查订单 SC20260519')
  assert.equal(input.caseInfo?.voiceRouting?.trigger, 'operator')
  assert.equal(session.pendingReply, undefined)
  assert.equal(session.intents.length, 0)
  assert.equal(session.status, 'active')
  // The next utterance is independent and now belongs to the agent.
  await call.start()
  assert.equal(session.messages.filter((m) => m.role === 'assistant').length, 1)
})
