import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import { defaultDiscovery, type DiscoveryState } from '../intentDiscovery.ts'
import { defaultAutomation, type InspectionPreview } from '../qualityConfig.ts'
import { discoverIntents } from '../server/discoverIntents.ts'
import { seed } from '../server/seed.ts'
import type { Message, State } from '../shared.ts'
import { diagnosticFilters } from '../turnSignals.ts'
import { buildTurns, interruptedTurn, turnStatus } from '../turns.ts'
import { environment } from './httpFixture.ts'

type Workspace = Awaited<ReturnType<typeof environment>>
const text = '如何激活星云徽章'
const endpoint = '/quality/discovery'

async function scan({ admin }: Workspace) {
  const { revision }: DiscoveryState = await admin.call(endpoint)
  const { last }: DiscoveryState = await admin.call(endpoint + '/run', { revision })
  assert.ok(last)
  return last
}

function rotate({ store }: Workspace) {
  // Let the real save and reload paths trim their own windows. Never delete
  // an event or mutate the in-memory history to simulate a rollover.
  for (let n = 0; n < 3000; n++) store.emit('test.rotate')
  store.save()
  assert.equal(store.state.events.length, 3000)
  assert.ok(store.state.events.every((e) => e.type === 'test.rotate'))
}

// Import into a fresh run each time. Merging an older row could retain its
// interruption flag and hide a regression in the current conversion.
async function checkInterruption(env: Workspace, sessionId: string, turnId: string, run: string) {
  const preview: InspectionPreview = await env.admin.call('/quality/automation/preview', {
    config: { ...defaultAutomation, rules: ['interrupted'] },
  })
  assert.deepEqual(
    preview.hits.map((h) => [h.sessionId, h.messageId, h.reasons]),
    [[sessionId, turnId, ['interrupted']]],
  )
  const { report }: { report: EvidenceReport } = await env.admin.call('/evidence/sessions', {
    sessionId,
    run,
  })
  const rows = report.a.map((r) => r.data)
  assert.deepEqual(
    rows.filter((r) => r.interrupted === true).map((r) => r.turnId),
    [turnId],
  )
  const customer: Pick<State, 'sessions'> = await env.guest.call('/state')
  const messages = customer.sessions.find((s) => s.id === sessionId)!.messages
  const thread = env.store.getSession(sessionId)!
  const marked = thread.messages.filter(
    (m) => m.id === turnId || (m.turnId === turnId && m.role === 'assistant'),
  )
  assert.deepEqual(
    messages.filter((m) => m.interrupted).map((m) => m.id),
    marked.map((m) => m.id),
  )
  assert.ok(messages.every((m) => !('caseInfo' in m) && !('turnId' in m) && !('model' in m)))
}

test('流式首段打断后，事件滚出和重启不会让同文候选虚增到高频门槛', async (t) => {
  const env = await environment(t)
  const { guest, admin } = env
  let calls = 0
  const model = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const part = ++calls === 1 ? '只写了一半' : '完整回答'
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: part } }] }) + '\n\n')
    // The first response is deliberately left open until the client aborts.
    if (calls !== 1) res.end('data: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  await once(model, 'listening')
  t.after(() => {
    model.closeAllConnections()
    model.close()
  })
  const address = model.address()
  assert.ok(address && typeof address !== 'string')
  await admin.call(
    '/models',
    {
      kind: 'chat',
      name: '本地流式夹具',
      provider: 'openai',
      model: 'fixture',
      active: true,
      stream: true,
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
    },
    201,
  )
  const { id } = await guest.call('/sessions', {}, 201)
  const path = '/sessions/' + id
  const feed = await admin.events()
  assert.equal((await feed.read()).type, 'snapshot')
  const sending = guest.call(path + '/messages', { text })
  try {
    let frame = await feed.read()
    while (frame.type !== 'tokens') frame = await feed.read()
    assert.equal(frame.data[0].text, '只写了一半')
    await guest.call(path + '/messages', { text: '嗯嗯' })
  } finally {
    await admin.call(path + '/interrupt', {})
    await sending
    await feed.cancel()
  }
  const first = env.store.getSession(id)!
  const interrupted = first.messages[0]
  assert.equal(interrupted.caseInfo?.interrupted, true)
  assert.equal(typeof interrupted.caseInfo?.firstToken, 'number')
  assert.ok(interrupted.caseInfo?.promptVersion)
  assert.deepEqual(first.messages[2].caseInfo, { backchannel: true })
  assert.equal(first.messages[1].text, '只写了一半')
  assert.equal(first.messages[1].streaming, false)
  assert.equal(first.intents[0].type, 'unknown')
  assert.ok(
    env.store.state.events.some((e) => e.type === 'runtime.interrupted' && e.data.turnId === interrupted.id),
  )
  await guest.call(path + '/messages', { text })
  const normal = first.messages.find((m) => m.role === 'user' && m.id !== interrupted.id && m.text === text)!
  const other = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + other.id + '/messages', { text })
  const before = await scan(env)
  assert.deepEqual([before.scanned, before.candidates, before.qualified], [2, 2, 0])
  await checkInterruption(env, id, interrupted.id, 'stream-live')
  rotate(env)
  const after = await scan(env)
  assert.deepEqual([after.scanned, after.candidates, after.qualified], [2, 2, 0])
  await checkInterruption(env, id, interrupted.id, 'stream-rotated')
  await env.reopenWorkspace()
  const restored = await scan(env)
  assert.deepEqual([restored.scanned, restored.candidates, restored.qualified], [2, 2, 0])
  const turns = buildTurns(env.store.state)
  assert.equal(turnStatus(turns.find((t) => t.input.id === interrupted.id)!), '已打断')
  await checkInterruption(env, id, interrupted.id, 'stream-reopened')
  await guest.call(path + '/messages', { text })
  const report = await scan(env)
  assert.deepEqual([report.scanned, report.candidates, report.qualified], [3, 3, 1])
  assert.equal(report.groups[0].count, 3)
  const samples = report.groups[0].samples.map((s) => s.messageId)
  assert.ok(samples.includes(normal.id))
  assert.ok(!samples.includes(interrupted.id))
  assert.equal(calls, 4)
})

test('旧版待回复输入没有 caseInfo，恢复时仍须补记打断，避免重启反馈成为有效回答', async (t) => {
  const env = await environment(t)
  const { guest } = env
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text })
  const thread = env.store.getSession(id)!
  const [input, draft] = thread.messages
  assert.equal(input.role, 'user')
  assert.equal(draft.role, 'assistant')
  delete input.caseInfo
  thread.pendingReply = { turnId: input.id, startedAt: Date.now(), text: '等待中' }
  Object.assign(draft, { text: '半条回复', streaming: true })
  env.store.save(true)
  await env.reopenWorkspace()
  const recovered = env.store.getSession(id)!
  assert.equal(recovered.messages[0].caseInfo?.interrupted, true)
  assert.equal(recovered.messages[1].streaming, false)
  assert.equal(recovered.messages[1].caseInfo, undefined)
  await checkInterruption(env, id, input.id, 'recovered-live')
  assert.equal((await scan(env)).scanned, 0)
  rotate(env)
  await env.reopenWorkspace()
  const state: State = await env.admin.call('/state')
  assert.ok(!state.events.some((e) => e.type === 'runtime.recovered'))
  assert.equal(turnStatus(buildTurns(state)[0]), '已打断')
  await checkInterruption(env, id, input.id, 'recovered-reopened')
  assert.equal((await scan(env)).scanned, 0)
})

test('同名不同会话输入以各自原轮标记为准，旧附和词、残留答复均不能参加聚类', () => {
  const state = seed(false)
  const now = Date.now()
  function add(id: string, caseInfo?: Message['caseInfo']) {
    state.sessions.push({
      id,
      agentId: 'mia',
      status: 'active',
      channel: 'chat',
      name: '客户',
      createdAt: now,
      updatedAt: now,
      messages: [
        { id: 'same', role: 'user', text, caseInfo, createdAt: now },
        { id: 'response', turnId: 'same', role: 'assistant', text: '保留内容', createdAt: now },
      ],
      intents: [
        {
          id: 'intent',
          type: 'unknown',
          messageId: 'same',
          status: 'unknown',
          createdAt: now,
          confidence: 0,
          risk: 'low',
          revision: 1,
          entities: {},
        },
      ],
    })
  }
  add('short', { backchannel: true })
  add('cut', { interrupted: true })
  // Persisted data may contain non-boolean flags. Only explicit true marks
  // an interrupted generation or acknowledgement.
  add('malformed', JSON.parse('{"interrupted":"false","backchannel":1}'))
  add('legacy')
  state.events.push({
    id: 'noop',
    sessionId: 'legacy',
    tenantId: 'default',
    version: 1,
    time: now,
    traceId: 'same',
    type: 'runtime.interrupted',
    data: { turnId: 'same', generation: false },
  })
  add('zero', { firstToken: 0, latency: 0 })
  add('versioned', { promptVersion: 'draft', policyVersion: 'policy' })
  const report = discoverIntents(state, defaultDiscovery, now)
  assert.equal(report.scanned, 4)
  assert.deepEqual(report.groups[0].samples.map((s) => s.sessionId).sort(), [
    'legacy',
    'malformed',
    'versioned',
    'zero',
  ])
  // Identical IDs in other sessions and false or malformed flags are not evidence.
  const turns = buildTurns(state)
  assert.deepEqual(
    turns.filter(interruptedTurn).map((t) => t.session.id),
    ['cut'],
  )
  const legacy = turns.find((t) => t.session.id === 'legacy')!
  const original = legacy.events[0]
  for (const type of ['runtime.interrupted', 'runtime.recovered']) {
    const event = { ...original, type, data: { generation: true } }
    const recovered = { ...legacy, events: [original, event] }
    assert.equal(interruptedTurn(recovered), true)
    const unrelated = { ...legacy, events: [{ ...event, data: { generation: true, turnId: 'another' } }] }
    const interrupted = diagnosticFilters([recovered, unrelated]).find((row) => row.label === '生成被打断')
    assert.deepEqual(interrupted?.rows, [recovered])
    assert.equal(interruptedTurn({ ...legacy, events: [{ ...event, data: { generation: 'false' } }] }), false)
    assert.equal(
      interruptedTurn({ ...legacy, events: [{ ...event, data: { generation: true, turnId: 'another' } }] }),
      false,
    )
  }
  assert.equal(
    turnStatus({ ...legacy, events: [], responses: [{ ...legacy.responses[0], interrupted: true }] }),
    '已打断',
  )
  assert.equal(
    interruptedTurn({ ...legacy, events: [], input: { ...legacy.input, interrupted: true } }),
    true,
  )
})
