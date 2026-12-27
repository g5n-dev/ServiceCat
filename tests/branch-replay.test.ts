import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { maxBranchHistory, maxBranchInputs } from '../sandbox.ts'
import { replayBranch } from '../server/branchReplay.ts'
import { replayCheckpoint } from '../server/replayCheckpoint.ts'
import { seed } from '../server/seed.ts'
import { readTurnHistory } from '../server/turnHistory.ts'
import type { State } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

const path = '/evaluations/branch'

function replayFixture() {
  const state = seed(false)
  const prefix = Array.from({ length: maxBranchHistory }, (_, i) => '营业时间 ' + i)
  const original = '保修期限'
  const rewrite = '退款政策'
  state.sessions = [
    {
      id: 'replay',
      name: '',
      agentId: 'mia',
      channel: 'chat',
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
      messages: [...prefix, original].map((text, i) => ({ id: String(i), role: 'user', text, createdAt: i })),
      intents: [],
    },
  ]
  const session = state.sessions[0]
  const request = {
    sessionId: session.id,
    messageId: session.messages.at(-1)!.id,
    inputs: [rewrite],
    sandbox: { tools: {} },
  }
  return { state, session, request, prefix, original, rewrite }
}

test('原轮和改写回放均让出事件循环，取消时不再处理剩余前文', async () => {
  const { state, session, request, prefix, original, rewrite } = replayFixture()
  const before = structuredClone(state)
  for (const trigger of [prefix[0], original]) {
    const controller = new AbortController()
    const seen = new Set<string>()
    function search(text: string) {
      if (text === trigger && !seen.size) {
        // Like a disconnect, this cannot run until the replay gives the
        // event loop a turn. No timer or minimum CPU speed is assumed.
        setImmediate(() => controller.abort())
      }
      if (text === trigger || seen.size) seen.add(text)
      return []
    }
    await assert.rejects(replayBranch(state, session, request, { search }, controller.signal), {
      name: 'AbortError',
    })
    assert.ok(seen.has(trigger))
    assert.ok(!seen.has(prefix.at(-1)!))
    assert.ok(!seen.has(rewrite))
    assert.deepEqual(state, before)
  }
  const retry = await replayBranch(
    state,
    session,
    request,
    { search: () => [] },
    new AbortController().signal,
  )
  assert.equal(retry?.contextCount, maxBranchHistory)
  assert.equal(retry?.original.text, original)
  assert.equal(retry?.branch[0].text, rewrite)
  assert.deepEqual(state, before)
})

test('回放开始前和最后一轮内取消都不能返回报告或写入源会话', async () => {
  const { state, session, request, rewrite } = replayFixture()
  const before = structuredClone(state)
  for (const early of [true, false]) {
    const controller = new AbortController()
    const reason = Error('已取消回放')
    let reached = false
    function search(text: string) {
      reached = true
      if (text === rewrite) controller.abort(reason)
      return []
    }
    if (early) controller.abort(reason)
    await assert.rejects(
      replayBranch(state, session, request, { search }, controller.signal),
      (e) => e === reason,
    )
    assert.equal(reached, !early)
    assert.deepEqual(state, before)
  }
})

test('两次回放只读一次前文，原轮后复核失效不交付部分报告', async () => {
  const { state, session, request, original, rewrite } = replayFixture()
  const before = structuredClone(state)
  const seen = new Set<string>()
  function search(text: string) {
    seen.add(text)
    return []
  }
  const { signal } = new AbortController()
  const stale = Error('工作区已发生变化')
  const checkpoint = replayCheckpoint(signal, () => {
    if (seen.has(original)) throw stale
  })
  let reads = 0
  const replay = replayBranch(state, session, request, { search }, signal, checkpoint, (source, id) => {
    reads++
    return readTurnHistory(source, id)
  })
  await assert.rejects(replay, (e) => e === stale)
  assert.equal(reads, 1)
  assert.ok(seen.has(original))
  assert.ok(!seen.has(rewrite))
  assert.deepEqual(state, before)
})

async function setup(t: TestContext) {
  const env = await environment(t)
  const { id: sessionId } = await env.guest.call('/sessions', { channel: 'voice' }, 201)
  const session = () => env.store.getSession(sessionId)!
  async function say(text: string) {
    await env.guest.call('/sessions/' + sessionId + '/messages', { text })
    return session().messages.findLast((m) => m.role === 'user')!.id
  }
  const request = (messageId: string, ...inputs: string[]) => ({
    sessionId,
    messageId,
    inputs,
    sandbox: { tools: {} },
  })
  return { env, say, session, request }
}

test('回放从锚点之前开始，排除附和与将来消息，替换和原分支分别继承正确的订单号', async (t) => {
  const { env, say, request } = await setup(t)
  await say('查订单 SC20260518')
  const backchannel = await say('嗯')
  await env.admin.call(path, request(backchannel, '查物流'), 409)
  const anchor = await say('快递到哪了')
  const input = request(anchor, '不对，我的意思是查订单 SC20260519', '快递到哪了')
  const run = () => env.admin.call(path, input)
  const first = await run()
  assert.equal(first.contextCount, 1)
  assert.equal(first.original.text, '快递到哪了')
  assert.equal(first.original.intents[0].type, 'logistics.query')
  assert.equal(first.original.intents[0].orderId, 'SC20260518')
  assert.equal(first.branch.length, 2)
  assert.equal(first.branch[0].intents[0].orderId, 'SC20260519')
  assert.equal(first.branch[1].intents[0].type, 'logistics.query')
  assert.equal(first.branch[1].intents[0].orderId, 'SC20260519')
  const { branch } = await env.admin.call(path, request(anchor, '转人工客服', '取消订单 SC20260518'))
  assert.equal(branch.length, 1)
  assert.equal(branch[0].handoff, true)
  // A later stop closes older intents in place. Reading the current intent
  // objects of the earlier messages would reconstruct a different past.
  await say('不用了')
  await say('查订单 SC20260519')
  await env.reopenWorkspace()
  const before = structuredClone(env.store.state)
  assert.deepEqual(await run(), first)
  assert.deepEqual(env.store.state, before)
})

test('插问打断双单查询后回放可续接任一单，但改写被打断的锚点时不继承后来的打断', async (t) => {
  const env = await environment(t)
  const { call } = env.admin
  const { id: sessionId } = await call(
    '/sessions',
    { agentId: 'mia', channel: 'voice', simulation: { delayMs: 600, fail: false } },
    201,
  )
  const session = env.store.getSession(sessionId)!
  const say = (text: string) => call('/sessions/' + sessionId + '/messages', { text })
  const replay = (messageId: string, ...inputs: string[]) =>
    call(path, { sessionId, messageId, inputs, sandbox: { tools: {} } })
  const query = '查订单 SC20260518，查订单 SC20260519'
  const aside = '你们几点上班'
  const resume = '继续查订单 SC20260518'
  await say('嗯')
  const sending = say(query)
  for (let i = 0; i < 200 && !session.pendingReply; i++) await delay(5)
  const first = session.pendingReply?.turnId
  assert.ok(first)
  await say(aside)
  await sending
  assert.equal(session.messages.find((m) => m.id === first)?.caseInfo?.interrupted, true)
  const reads = env.store.state.tasks.filter((job) => job.capabilityId === 'order.query')
  assert.equal(reads.length, 2)
  for (let i = 0; i < 300 && reads.some((job) => job.status !== 'completed'); i++) await delay(10)
  assert.ok(reads.every((job) => job.status === 'completed'))
  await say(resume)
  const anchor = session.messages.findLast((m) => m.role === 'user')!
  assert.equal(anchor.caseInfo?.continuedFrom, first)
  await env.reopenWorkspace()
  const before = structuredClone(env.store.state)
  const { contextCount, original, branch } = await replay(anchor.id, '继续查订单 SC20260519')
  assert.equal(contextCount, 2)
  for (const [turn, order] of [
    [original, 'SC20260518'],
    [branch[0], 'SC20260519'],
  ]) {
    assert.equal(turn.resumedFrom, 2)
    assert.deepEqual(turn.jobs, [])
    assert.equal(turn.intents.length, 1)
    assert.equal(turn.intents[0].orderId, order)
  }
  const earlier = await replay(first, query, aside, resume)
  assert.equal(earlier.branch[2].resumedFrom, undefined)
  assert.deepEqual(earlier.branch[2].jobs, [{ capabilityId: 'order.query', status: 'completed' }])
  assert.deepEqual(env.store.state, before)
})

test('插问物流后续接待补单号的撤单，不能拿插问单号或未来补充的单号代填', async (t) => {
  const { env, say, session, request } = await setup(t)
  await say('取消订单')
  await say('查物流 SC20260519')
  const anchor = await say('继续取消订单')
  await say('SC20260519')
  assert.equal(session().intents[0].status, 'cancelled')
  const before = structuredClone(env.store.state)
  const { contextCount, original, branch } = await env.admin.call(
    path,
    request(anchor, '继续取消订单', 'SC20260518'),
  )
  assert.equal(contextCount, 2)
  assert.equal(original.resumedFrom, 1)
  assert.match(original.reply, /订单号/)
  assert.equal(branch[0].resumedFrom, 1)
  assert.deepEqual(branch[0].jobs, [])
  assert.match(branch[0].reply, /订单号/)
  assert.equal(branch[1].intents[0].type, 'order.cancel')
  assert.equal(branch[1].intents[0].orderId, 'SC20260518')
  assert.equal(branch[1].jobs.length, 1)
  assert.equal(branch[1].jobs[0].status, 'waiting_approval')
  assert.deepEqual(env.store.state, before)
})

test('跨单续接只复用原审批，多笔待审批需澄清，撤回真实审批也不改变此前的回放', async (t) => {
  const { env, say, request } = await setup(t)
  await say('取消订单 SC20260518')
  const anchor = await say('查物流 SC20260519')
  const pending = env.store.state.tasks.find((job) => job.capabilityId === 'order.cancel')!
  assert.equal(pending.status, 'waiting_approval')
  const before = structuredClone(env.store.state)
  const input = request(anchor, '查物流 SC20260519', '继续取消订单')
  const first = await env.admin.call(path, input)
  assert.equal(first.branch[1].resumedFrom, 1)
  assert.match(first.branch[1].reply, /审批/)
  assert.deepEqual(first.branch[1].jobs, [])
  const { branch } = await env.admin.call(
    path,
    request(anchor, '取消订单 SC20260519', '继续取消订单', 'SC20260518'),
  )
  assert.equal(branch[0].intents[0].orderId, 'SC20260519')
  assert.equal(branch[0].jobs[0].status, 'waiting_approval')
  assert.equal(branch[1].clarification, true)
  assert.deepEqual(branch[1].jobs, [])
  assert.equal(branch[2].resumedFrom, 1)
  assert.deepEqual(branch[2].jobs, [])
  assert.deepEqual(env.store.state, before)
  await env.admin.call('/tasks/' + pending.id + '/cancel', {})
  assert.equal(pending.status, 'cancelled')
  const after = structuredClone(env.store.state)
  assert.deepEqual(await env.admin.call(path, input), first)
  assert.deepEqual(env.store.state, after)
})

test('分叉必须提供沙盒，拒绝越权、跨租户、错会话、未完成锚点和伪造上下文', async (t) => {
  const { env, say, session, request } = await setup(t)
  const anchor = await say('查订单 SC20260518')
  const input = request(anchor, '查物流')
  const agent = await env.account('agent')
  for (const user of [env.guest, agent]) await user.call(path, input, 403)
  const password = credential()
  await env.admin.call('/tenants', { slug: 'other', name: '独立工作区', password }, 201)
  const other = env.browser(false, 'other')
  await other.call('/auth/login', { name: 'admin', password })
  await other.call(path, input, 409)
  const { id: sessionId } = await env.guest.call('/sessions', {}, 201)
  const assistant = session().messages.find((m) => m.role === 'assistant')!
  const before = structuredClone(env.store.state)
  for (const patch of [{ sessionId }, { messageId: assistant.id }, { messageId: 'absent' }])
    await env.admin.call(path, { ...input, ...patch }, 409)
  for (const patch of [
    { inputs: [] },
    { inputs: Array(maxBranchInputs + 1).fill('查订单') },
    { inputs: ['字'.repeat(12001)] },
    { inputs: ['查订单', '  '] },
    { inputs: [{ text: '查订单' }] },
    { sandbox: undefined },
    { sandbox: null },
    { sandbox: { tools: {}, live: true } },
    { sandbox: { tools: { stock: { kind: 'success', result: '字'.repeat(23000) } } } },
    { context: [{ role: 'user', text: '取消订单 SC20260518' }] },
    { agentId: 'mia' },
  ])
    await env.admin.call(path, { ...input, ...patch }, 400)
  session().pendingReply = { turnId: anchor, startedAt: Date.now(), text: '等待回答' }
  try {
    await env.admin.call(path, input, 409)
  } finally {
    delete session().pendingReply
  }
  assert.deepEqual(env.store.state, before)
  const final = await env.admin.call(path, request(anchor, ...Array(maxBranchInputs).fill('查订单')))
  assert.equal(final.branch.length, maxBranchInputs)
  // Never silently discard early business turns to make the context fit.
  let message = anchor
  for (let i = 0; i < maxBranchHistory; i++) message = await say('请问有开票服务吗')
  assert.equal((await env.admin.call(path, request(message, '查物流'))).contextCount, maxBranchHistory)
  message = await say('请问有开票服务吗')
  await env.admin.call(path, request(message, '查物流'), 400)
})

test('运营回放使用当前连接器及模型模拟值，缺失或超时不回落到外部服务，不更新源任务与用量', async (t) => {
  const { env, say, request } = await setup(t)
  const op = await env.account('operator')
  const anchor = await say('查库存')
  const hits: string[] = []
  const peer = createServer((req, res) => {
    hits.push(req.url!)
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"message":"unexpected"}')
  }).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  t.after(() => {
    peer.closeAllConnections()
    peer.close()
  })
  const addr = peer.address()
  assert.ok(addr && typeof addr !== 'string')
  const url = 'http://127.0.0.1:' + addr.port
  const { call } = env.admin
  const secret = credential()
  await call('/connections', {
    id: 'store',
    name: '商店',
    kind: 'http',
    enabled: true,
    auth: 'bearer',
    secret,
    url,
  })
  await call('/capabilities', {
    id: 'stock',
    name: '库存查询',
    kind: 'http',
    method: 'GET',
    risk: 'low',
    description: '',
    connectionId: 'store',
    enabled: true,
    url: 'stock',
    timeoutMs: 2000,
  })
  const agent = ((await call('/state')) as State).agents[0]
  await call('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, 'stock'] })
  await call('/rules', {
    id: 'stock.query',
    name: '库存',
    type: 'stock.query',
    capabilityId: 'stock',
    keywords: ['查库存'],
    priority: 100,
    enabled: true,
    risk: 'low',
  })
  await call(
    '/models',
    { name: '对话', model: 'fixture', provider: 'openai', active: true, stream: false, baseUrl: url + '/v1' },
    201,
  )
  const input = request(anchor, '查库存', '今天的天气如何')
  const before = structuredClone(env.store.state)
  const simulate = (message: string) =>
    op.call(path, {
      ...input,
      sandbox: {
        tools: { stock: { kind: 'success', result: { message, internal: '不应展示的工具字段' } } },
        model: '沙盒天气答复',
      },
    })
  const [result, parallel] = await Promise.all([simulate('沙盒剩余三件'), simulate('沙盒无库存')])
  assert.match(parallel.branch[0].reply, /沙盒无库存/)
  assert.doesNotMatch(JSON.stringify(result), /沙盒无库存|不应展示的工具字段/)
  assert.deepEqual(result.branch[0].jobs, [{ capabilityId: 'stock', status: 'completed' }])
  assert.match(result.original.reply, /沙盒剩余三件/)
  assert.match(result.branch[0].reply, /沙盒剩余三件/)
  assert.match(result.branch[1].reply, /沙盒天气答复/)
  for (const sandbox of [{ tools: {} }, { tools: { stock: { kind: 'timeout' } } }]) {
    const failed = await op.call(path, { ...input, sandbox })
    assert.equal(failed.branch[0].jobs[0].status, 'failed')
    assert.doesNotMatch(JSON.stringify(failed), /沙盒剩余三件|沙盒天气答复/)
  }
  assert.deepEqual(hits, [])
  assert.ok(!JSON.stringify(result).includes(secret))
  assert.ok(!JSON.stringify(result).includes(url))
  assert.deepEqual(env.store.state, before)
})

const attachment = {
  name: '仅属于原会话的说明.txt',
  mime: 'text/plain',
  url: 'data:text/plain;base64,' + Buffer.from('原始附件不可回放').toString('base64'),
}

test('原轮与续写只保留附件存在性，纯文本改写不复用附件，重启后与正式路由一致', async (t) => {
  const { env, say, request, session } = await setup(t)
  await say('取消订单 SC20260518')
  const attached = '继续取消订单'
  const { id: sessionId } = session()
  await env.guest.call('/sessions/' + sessionId + '/messages', { text: attached, attachments: [attachment] })
  const anchor = session().messages.findLast((m) => m.role === 'user')!
  assert.equal(session().intents.at(-1)?.status, 'missing')
  const text = 'SC20260519'
  const next = await say(text)
  const live = session().intents.at(-1)!
  assert.equal(live.type, 'order.cancel')
  assert.equal(live.status, 'waiting_approval')
  await env.reopenWorkspace()
  const { state } = env.store
  const before = structuredClone(state)
  const replay = (id: string, ...inputs: string[]) => env.admin.call(path, request(id, ...inputs))
  const exact = await replay(anchor.id, attached)
  assert.equal(exact.original.intents[0].status, 'missing')
  assert.equal(exact.original.resumedFrom, undefined)
  assert.deepEqual(exact.original.jobs, [])
  assert.deepEqual(exact.branch, [exact.original])
  const extended = await replay(anchor.id, attached, text)
  assert.deepEqual(extended.branch[0], exact.original)
  const changed = await replay(anchor.id, '继续取消订单！')
  assert.equal(changed.branch[0].resumedFrom, 1)
  assert.equal(changed.branch[0].intents[0].orderId, 'SC20260518')
  const later = await replay(next, text)
  assert.equal(later.contextCount, 2)
  assert.equal(later.original.intents[0].type, live.type)
  assert.equal(later.original.intents[0].orderId, text)
  assert.deepEqual(later.original.jobs, [{ capabilityId: live.type, status: live.status }])
  assert.deepEqual(extended.branch[1], later.original)
  const [preview] = await env.admin.call('/evaluations/rehearse', {
    agentId: 'mia',
    source: { kind: 'turn', sessionId },
    rows: [{ id: next, text, expected: live.type }],
    sandbox: { tools: {} },
  })
  assert.equal(preview.actual, live.type)
  assert.equal(preview.passed, true)
  const wire = JSON.stringify([exact, extended, changed, later, preview])
  for (const value of Object.values(attachment)) assert.ok(!wire.includes(value))
  assert.deepEqual(state, before)
})

test('纯附件前文占一轮，继续不会错误续接更早的订单审批', async (t) => {
  const { env, say, session, request } = await setup(t)
  const { id: sessionId } = session()
  await say('取消订单 SC20260518')
  await env.guest.call('/sessions/' + sessionId + '/messages', { text: '', attachments: [attachment] })
  const anchor = await say('继续')
  const live = session().intents.at(-1)!
  assert.equal(live.type, 'unknown')
  await env.reopenWorkspace()
  const before = structuredClone(env.store.state)
  const report = await env.admin.call(path, request(anchor, '继续'))
  assert.equal(report.contextCount, 2)
  assert.equal(report.original.resumedFrom, undefined)
  assert.equal(report.original.intents[0].type, live.type)
  const [preview] = await env.admin.call('/evaluations/rehearse', {
    agentId: 'mia',
    source: { kind: 'turn', sessionId },
    rows: [{ id: anchor, text: '继续', expected: 'order.cancel' }],
    sandbox: { tools: {} },
  })
  assert.equal(preview.contextCount, 2)
  assert.equal(preview.actual, live.type)
  assert.equal(preview.passed, false)
  assert.deepEqual(env.store.state, before)
})

test('重复或错位锚点、未封口前文在分叉和路由复测中一致拒绝', async (t) => {
  const { env, say, session, request } = await setup(t)
  const { id: sessionId } = session()
  const first = await say('取消订单')
  const text = 'SC20260518'
  const id = await say(text)
  const anchor = session().messages.find((m) => m.id === id)!
  const blocked = async () => {
    const before = structuredClone(env.store.state)
    await env.admin.call(path, request(id, text), 409)
    const [result] = await env.admin.call('/evaluations/rehearse', {
      agentId: 'mia',
      source: { kind: 'turn', sessionId },
      rows: [{ id, text, expected: 'unknown' }],
      sandbox: { tools: {} },
    })
    assert.equal(result.passed, false)
    assert.match(result.contextError, /失效|尚未完成/)
    assert.deepEqual(result.steps, [])
    assert.deepEqual(env.store.state, before)
  }
  session().messages.push({ ...anchor })
  await blocked()
  session().messages.pop()
  anchor.turnId = first
  await blocked()
  anchor.turnId = id
  const reply = session().messages.find((m) => m.role === 'assistant' && m.turnId === first)!
  reply.streaming = true
  await blocked()
  delete reply.streaming
  session().pendingReply = { turnId: first, text: '未完成', startedAt: 1 }
  await blocked()
  delete session().pendingReply
  assert.equal((await env.admin.call(path, request(id, text))).original.intents[0].type, 'order.cancel')
})
