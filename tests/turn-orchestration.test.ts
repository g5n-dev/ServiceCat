import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import type { EventRecord, Session } from '../shared.ts'
import { buildTurns } from '../turns.ts'
import { orchestration } from '../turnOrchestration.ts'
import { turnSignals } from '../turnSignals.ts'
import { environment } from './httpFixture.ts'

const question = '如何激活星云徽章'
async function setup(t: TestContext, respond: (res: ServerResponse) => void) {
  const env = await environment(t)
  const provider = createServer((req, res) => {
    req.resume()
    respond(res)
  }).listen(0, '127.0.0.1')
  t.after(() => {
    provider.closeAllConnections()
    provider.close()
  })
  await once(provider, 'listening')
  const addr = provider.address()
  assert.ok(addr && typeof addr !== 'string')
  await env.admin.call(
    '/models',
    {
      name: 'test',
      kind: 'chat',
      provider: 'openai',
      model: 'fixture',
      active: true,
      stream: true,
      timeoutMs: 2000,
      baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
    },
    201,
  )
  const { id } = await env.guest.call('/sessions', {}, 201)
  const route = '/sessions/' + id
  return {
    env,
    send: (text: string) => env.guest.call(route + '/messages', { text }),
    rows: () => buildTurns(env.store.state).reverse(),
  }
}

function answer(res: ServerResponse, text: string) {
  res
    .writeHead(200, { 'Content-Type': 'application/json' })
    .end(
      JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }),
    )
}

test('实时打断归到被取代轮，附和独立为 None，生成中不算空答；事件滚出和重启保留结果', async (t) => {
  let count = 0
  let ready!: () => void
  const pending = new Promise<void>((resolve) => {
    ready = resolve
  })
  const { env, send, rows } = await setup(t, (res) => {
    if (++count === 1) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '请留意' } }] }) + '\n\n')
      ready()
    } else answer(res, '您好。')
  })
  const first = send(question)
  await Promise.race([pending, first.then(() => assert.fail('应进入流式生成'))])
  await send('嗯嗯')
  const kinds = () => rows().map((row) => orchestration(row).kind)
  assert.deepEqual(kinds(), ['pending', 'none'])
  await send('还想了解星云徽章的颜色')
  await first
  assert.deepEqual(kinds(), ['interrupt', 'none', 'yield'])
  const stopped = orchestration(rows()[0])
  assert.equal(stopped.reason, '新一轮输入取代生成')
  assert.ok(stopped.at)
  assert.equal(count, 2)
  assert.doesNotMatch(JSON.stringify(await env.guest.call('/state')), /orchestration|new_input|caseInfo/)
  for (let i = 0; i < 3000; i++) env.store.emit('test.rotate')
  env.store.save()
  await env.reopenWorkspace()
  assert.ok(rows().every((t) => !t.events.length))
  assert.deepEqual(kinds(), ['interrupt', 'none', 'yield'])
  assert.deepEqual(orchestration(rows()[0]), stopped)
})

test('真实空响应和请求超时单列；上游错误及其本地兜底不计正常让出', async (t) => {
  let n = 0
  const { env, send, rows } = await setup(t, (res) => {
    if (++n === 1) answer(res, '  ')
    else if (n === 2) res.writeHead(503).end()
    else if (n === 3) return
    else answer(res, '请稍候。')
  })
  for (let i = 0; i < 4; i++) await send(question)
  const outcomes = rows().map((t) => orchestration(t))
  assert.deepEqual(
    outcomes.map((x) => x.kind),
    ['no_response', 'failed', 'no_response', 'yield'],
  )
  assert.deepEqual([outcomes[0].reason, outcomes[2].reason], ['模型完成但未返回文本', '模型请求超时'])
  assert.ok(rows()[0].responses.some((r) => r.role === 'assistant' && r.model === '本地规则'))
  assert.deepEqual(
    turnSignals(rows(), 'orchestration')
      .find((s) => s.label === '无响应')
      ?.rows.map((t) => t.ordinal),
    [1, 3],
  )
  assert.doesNotMatch(JSON.stringify(await env.guest.call('/state')), /orchestration|caseInfo/)
})

test('人工接管后需区分等待、已答与结束前未记录人工应答', async (t) => {
  const env = await environment(t)
  const { id } = await env.guest.call('/sessions', {}, 201)
  const path = '/sessions/' + id
  const kinds = () =>
    buildTurns(env.store.state)
      .reverse()
      .map((row) => orchestration(row).kind)
  await env.admin.call(path + '/takeover', {})
  await env.guest.call(path + '/messages', { text: '您好' })
  assert.deepEqual(kinds(), ['pending'])
  await env.admin.call(path + '/messages', { text: '请问有什么问题' })
  await env.guest.call(path + '/messages', { text: '还在吗' })
  assert.deepEqual(kinds(), ['yield', 'pending'])
  await env.admin.call(path + '/end', {})
  await env.reopenWorkspace()
  assert.deepEqual(kinds(), ['yield', 'no_response'])
})

test('迟到的 sim.interrupted 只影响原轮，竞速落选与已播片段不能单独判定结果', () => {
  const s: Session = {
    id: 's',
    channel: 'sim',
    status: 'active',
    createdAt: 10,
    updatedAt: 100,
    agentId: 'a',
    name: 'test',
    messages: [
      { role: 'user', id: 'u1', text: 'one', createdAt: 11, caseInfo: { latency: 0 } },
      { role: 'assistant', turnId: 'u1', id: 'a1', text: 'reply', createdAt: 11 },
      { role: 'user', id: 'u2', text: 'two', createdAt: 12, caseInfo: { latency: 1 } },
      { role: 'assistant', turnId: 'u2', id: 'a2', text: 'reply', createdAt: 13 },
      { role: 'user', id: 'u3', text: 'three', createdAt: 14 },
    ],
    intents: [],
  }
  const event = (
    type: string,
    time: number,
    turnId: string,
    data: Record<string, unknown> = {},
  ): EventRecord => ({
    id: type,
    sessionId: s.id,
    time,
    version: 1,
    tenantId: 't',
    traceId: 'same',
    type,
    data: { turnId, ...data },
  })
  const events = [
    event('sim.delivery', 15, 'u3'),
    event('voice.failed', 16, 'u2', { reason: 'timeout' }),
    event('model.failed', 17, 'u2', { routeDisposition: 'discarded' }),
    event('sim.interrupted', 18, 'u1'),
    event('sim.local_stop', 19, 'u1', { stopMs: 3 }),
  ]
  const turns = buildTurns({ sessions: [s], tasks: [], events }).reverse()
  assert.deepEqual(
    turns.map((t) => orchestration(t).kind),
    ['interrupt', 'yield', 'unknown'],
  )
  assert.equal(orchestration(turns[0]).at, 18)
  assert.equal(orchestration(turns[0]).source, '终端下行')
  const live = {
    ...turns[2],
    input: {
      ...turns[2].input,
      caseInfo: { orchestration: { reason: 'realtime_pending' as const, at: 14 } },
    },
  }
  assert.equal(orchestration(live).kind, 'pending')
  assert.equal(orchestration({ ...live, session: { ...s, status: 'ended' } }).kind, 'unknown')
  const counts = turnSignals(turns, 'orchestration')
  assert.equal(counts.flatMap((s) => s.rows).length, turns.length)
  assert.equal(new Set(counts.flatMap((s) => s.rows)).size, turns.length)
  assert.equal(orchestration({ ...turns[1], events: [event('sim.interrupted', 20, 'stale')] }).kind, 'yield')
  assert.equal(
    orchestration({ ...turns[1], events: [event('runtime.interrupted', 20, 'u2', { generation: false })] })
      .kind,
    'yield',
  )
  assert.equal(
    orchestration({ ...turns[1], events: [event('voice.failed', 20, 'u2', { stage: 'tts' })] }).kind,
    'failed',
  )
  assert.equal(
    orchestration({ ...turns[1], responses: [{ ...turns[1].responses[0], text: ' ' }] }).kind,
    'no_response',
  )
})

test('人工接管打断保留操作原因，恢复接待和写入新消息不回写原结果', async (t) => {
  let ready!: () => void
  const pending = new Promise<void>((resolve) => {
    ready = resolve
  })
  const { env, send, rows } = await setup(t, (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '请稍等' } }] }) + '\n\n')
    ready()
  })
  const first = send(question)
  await Promise.race([pending, first.then(() => assert.fail('应进入生成状态'))])
  const path = '/sessions/' + rows()[0].session.id
  await env.admin.call(path + '/takeover', {})
  await first
  await env.admin.call(path + '/messages', { text: '我接手处理。' })
  await env.admin.call(path + '/resume', {})
  await env.reopenWorkspace()
  assert.equal(orchestration(rows()[0]).kind, 'interrupt')
  assert.equal(orchestration(rows()[0]).reason, '人工接管停止生成')
})

test('大批次按轮单次归组，不重扫会话，不读取工具输入、结果或附件', () => {
  const s: Session = {
    id: 's',
    name: 'batch',
    channel: 'chat',
    agentId: 'a',
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
    intents: [],
    messages: [],
  }
  Object.defineProperty(s, 'messages', { get: () => assert.fail('不应读取整段会话') })
  let reads = 0
  const turns = Array.from({ length: 10000 }, (_, i) => {
    const id = String(i)
    const input: Session['messages'][number] = {
      role: 'user',
      id,
      createdAt: i,
      text: '问题',
      caseInfo: { latency: 3 },
    }
    Object.defineProperty(input, 'attachments', { get: () => assert.fail('不应读取附件') })
    const job = {
      id,
      sessionId: s.id,
      intentId: id,
      capabilityId: 'order.query',
      status: 'completed',
      createdAt: i,
      updatedAt: i,
      attempts: 1,
      input: {},
    }
    for (const key of ['result', 'input'])
      Object.defineProperty(job, key, { get: () => assert.fail('不应读取工具数据') })
    return {
      input,
      session: s,
      ordinal: i + 1,
      latency: 3,
      intents: [],
      jobs: [job],
      responses: [{ id: 'reply' + i, role: 'assistant' as const, text: '答复', createdAt: i + 3 }],
      get events() {
        reads++
        return []
      },
    }
  })
  const grouped = turnSignals(turns, 'orchestration')
  assert.equal(grouped.find((row) => row.label === '让出话轮')?.rows.length, 10000)
  assert.equal(reads, 10000)
})
