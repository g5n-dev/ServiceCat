import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { frequencyKinds, type FrequencyQuery, type FrequencyReport } from '../frequency.ts'
import { credential, environment } from './httpFixture.ts'

const route = '/quality/frequency'
type Env = Awaited<ReturnType<typeof environment>>
const report = (client: Env['admin'], query: FrequencyQuery): Promise<FrequencyReport> =>
  client.call(route, query)

async function conversation({ guest, store }: Env) {
  const { id } = await guest.call('/sessions', {}, 201)
  const session = store.getSession(id)!
  return {
    id,
    async ask(text: string) {
      await guest.call('/sessions/' + id + '/messages', { text })
      return session.messages.findLast((m) => m.role === 'user')!.id
    },
  }
}

test('问题与调用排行只对本工作区运营和管理员开放，未知维度及无效筛选拒绝执行', async (t) => {
  const env = await environment(t)
  const { admin, account, guest, browser } = env
  const request = { dimension: 'question' } as const
  await browser().call(route, request, 401)
  for (const actor of [guest, await account('agent')]) await actor.call(route, request, 403)
  const op = await account('operator')
  for (const invalid of [
    { dimension: 'result' },
    { days: -1 },
    { days: 2.5 },
    { source: 'other' },
    { channel: 'external' },
    { page: -1 },
    { unmatchedOnly: 'true' },
    { selected: ['order.query'] },
    { query: {} },
    { tenantId: 'south' },
  ])
    await op.call(route, { ...request, ...invalid }, 400)
  await (await conversation(env)).ask('查订单 SC20260519')
  assert.equal((await report(op, request)).totals.turns, 1)
  const password = credential()
  await admin.call('/tenants', { slug: 'south', name: '独立门店', password }, 201)
  const other = browser(false, 'south')
  await other.call('/auth/login', { name: 'admin', password })
  const empty = await report(other, { dimension: 'tool', selected: 'order.query' })
  assert.equal(empty.totals.turns, 0)
  assert.deepEqual(empty.rows, [])
  assert.deepEqual(empty.samples, [])
  assert.deepEqual(empty.related.question, [])
})

test('两会话三次查单合并问法，工具和预取独立计数，反查不泄露号码、不混入调试续聊', async (t) => {
  const env = await environment(t)
  const a = await conversation(env)
  const first = await a.ask('查订单 SC20260518')
  const second = await a.ask('查订单 SC20260519')
  const invoice = await a.ask('发票怎么下载，电话 13800138000')
  const b = await conversation(env)
  const third = await b.ask('查订单 SC20260519')
  await b.ask('取消订单 SC20260518')
  const orderTurns = new Set([first, second, third])
  const { admin } = env
  const branch = await admin.call('/sessions/' + a.id + '/fork', { messageId: first }, 201)
  await admin.call('/sessions/' + branch.id + '/messages', { text: '查订单 SC20260518' })
  const results = await report(admin, { dimension: 'question', days: 7, source: 'live' })
  const { turns, sessions, attempts, unmatched } = results.totals
  assert.deepEqual(
    { turns, sessions, attempts, unmatched },
    { turns: 5, sessions: 2, attempts: 3, unmatched: 1 },
  )
  assert.equal(results.rows.length, 3)
  assert.equal(results.rows[0].count, 3)
  assert.equal(results.rows[0].sessions, 2)
  assert.equal(results.related.tool[0].key, 'order.query')
  assert.equal(results.related.tool[0].count, 3)
  assert.equal(results.related.prefetch[0].reused, 3)
  const byTool = await report(admin, { dimension: 'tool', selected: 'order.query' })
  assert.deepEqual(
    byTool.rows.map((row) => row.key),
    ['order.query'],
  )
  assert.equal(byTool.selected?.count, 3)
  assert.equal(byTool.related.question.length, 1)
  assert.equal(byTool.related.question[0].key, results.rows[0].key)
  assert.deepEqual(new Set(byTool.samples.map((s) => s.id)), orderTurns)
  const filtered = await report(admin, {
    dimension: 'question',
    unmatchedOnly: true,
    agentId: 'mia',
    channel: 'chat',
  })
  assert.equal(filtered.rows.length, 1)
  assert.match(filtered.rows[0].label, /发票/)
  assert.deepEqual(
    filtered.samples.map((s) => s.id),
    [invoice],
  )
  assert.deepEqual(filtered.related.tool, [])
  const searched = await report(admin, { dimension: 'question', query: '发票' })
  assert.deepEqual(
    searched.rows.map((row) => row.key),
    filtered.rows.map((row) => row.key),
  )
  assert.deepEqual((await report(admin, { dimension: 'tool', channel: 'phone' })).rows, [])
  const sandbox = await report(admin, { dimension: 'tool', source: 'sandbox' })
  assert.equal(sandbox.totals.turns, 1)
  assert.equal(sandbox.totals.attempts, 1)
  assert.doesNotMatch(
    JSON.stringify([results, byTool, filtered, searched, sandbox]),
    /SC2026051[89]|13800138000/,
  )
})

test('同轮查两单只占一轮，事件轮转及重启后仍由任务还原，全维度不读取延迟结果', async (t) => {
  const env = await environment(t)
  const { admin } = env
  const id = await (await conversation(env)).ask('查订单 SC20260518，再查订单 SC20260519')
  const task = env.store.state.tasks[0]
  task.result = { message: 'private-result'.repeat(1024) }
  await env.reopenWorkspace()
  const restored = env.store.getTask(task.id)!
  const descriptor = Object.getOwnPropertyDescriptor(restored, 'result')!
  assert.ok(descriptor.get)
  env.store.state.events.length = 0
  let reads = 0
  Object.defineProperty(restored, 'result', {
    ...descriptor,
    get() {
      reads++
      return descriptor.get!.call(this)
    },
  })
  try {
    for (const dimension of frequencyKinds) {
      const data = await report(admin, { dimension })
      assert.equal(data.totals.turns, 1)
      assert.equal(data.totals.attempts, 2)
      assert.doesNotMatch(JSON.stringify(data), /private-result|SC2026051[89]/)
      if (dimension !== 'tool') continue
      assert.equal(data.rows.length, 1)
      assert.equal(data.rows[0].count, 2)
      assert.equal(data.rows[0].turns, 1)
      assert.equal(data.rows[0].completed, 2)
      assert.equal(data.related.question[0].count, 1)
      assert.deepEqual(
        data.samples.map((s) => s.id),
        [id],
      )
    }
    assert.equal(reads, 0)
  } finally {
    Object.defineProperty(restored, 'result', descriptor)
  }
})

test('下一轮之后才批准的知识查询按系统回执关联原问题，不能记到新一轮', async (t) => {
  const env = await environment(t)
  const { admin, store } = env
  await admin.call(
    '/knowledge/tenant/documents/warranty',
    {
      title: '耳机保修',
      content: '耳机保修两年。',
      keywords: ['耳机保修'],
      publish: true,
    },
    200,
    'PUT',
  )
  const a = await conversation(env)
  const direct = await a.ask('耳机保修多久')
  await admin.call('/policy', { ...store.state.policy, approval: 'all' })
  const pending = await a.ask('耳机保修多久')
  const job = store.state.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  await a.ask('发票怎么下载')
  const before = await report(admin, { dimension: 'knowledge' })
  assert.equal(before.totals.attempts, 1)
  assert.deepEqual(
    before.samples.map((s) => s.id),
    [direct],
  )
  await admin.call('/tasks/' + job.id + '/approve', {})
  const after = await report(admin, { dimension: 'knowledge' })
  assert.equal(after.totals.attempts, 2)
  assert.equal(after.rows.length, 1)
  assert.equal(after.rows[0].label, '耳机保修')
  assert.equal(after.rows[0].count, 2)
  assert.deepEqual(new Set(after.samples.map((s) => s.id)), new Set([direct, pending]))
  assert.equal(after.related.question.length, 1)
  assert.equal(after.related.question[0].count, 2)
  assert.doesNotMatch(JSON.stringify(after), /两年|发票/)
})

test('重复临时转写只沿用一次预取，正式消息重传不抬高问题频次或工具调用次数', async (t) => {
  const env = await environment(t)
  const { guest, admin } = env
  const { id } = await conversation(env)
  const base = '/sessions/' + id
  const text = '查订单 SC20260518'
  for (let i = 0; i < 2; i++) await guest.call(base + '/partial', { text })
  assert.equal((await report(admin, { dimension: 'question' })).totals.turns, 0)
  const payload = { text, clientMessageId: randomUUID() }
  for (let i = 0; i < 2; i++) await guest.call(base + '/messages', payload)
  const data = await report(admin, { dimension: 'prefetch' })
  const { count, turns, reused, carried } = data.rows[0]
  assert.deepEqual({ count, turns, reused, carried }, { count: 2, turns: 1, reused: 1, carried: 1 })
  assert.equal(data.related.question[0].count, 1)
  assert.equal(data.related.tool[0].count, 1)
  assert.equal(data.totals.attempts, 1)
})
