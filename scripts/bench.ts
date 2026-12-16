// tsx scripts/bench.ts [calls] [concurrency] [--nested] [--timing] [--split]
import assert from 'node:assert/strict'
import { createDriver, type Operation } from './bench-drive.ts'
import { cpus } from 'node:os'
import type { Intent, Session } from '../shared.ts'
import { benchmark, count, unique, verifyOrder } from './bench-local.ts'

const args = process.argv.slice(2)
const nested = args.includes('--nested')
const split = args.includes('--split')
const timing = split || args.includes('--timing')
const params = args.filter((arg) => arg !== '--nested' && arg !== '--timing' && arg !== '--split')
assert.ok(
  params.length <= 2 &&
    args.length === params.length + Number(nested) + Number(args.includes('--timing')) + Number(split),
  'Usage: bench [calls] [concurrency] [--nested] [--timing] [--split]',
)
const calls = count(params[0], 500, 'calls')
const concurrency = count(params[1], 16, 'concurrency')
const workers = Math.min(calls, concurrency)
const warmup = 30
const text = nested ? '查一下昨天的订单，没发货就取消，另外营业时间' : '查询订单 SC20260519'

const output = await benchmark(async (fixture) => {
  const { state, post } = fixture
  const run = createDriver(fixture, split, timing)
  const out: Record<string, unknown> = {
    node: process.version,
    processor: cpus()[0]?.model,
    client: split ? 'child process' : 'same process',
    concurrency,
    calls,
    workers,
    warmup,
    measurement:
      'Loopback HTTP including JSON encode/decode. Per-stage wall time and nearest-rank latency per request. Excludes login, preview warm-up and result verification.',
  }
  if (timing)
    out.serverMeasurement =
      'Paired monotonic timestamps. clientSetup: start to undici sendHeaders. dispatchWait: sendHeaders to Node HTTP request event. fromDispatch: request event to client JSON decode. server: request event to response finish (overlapping). Tail shares use summed durations of the slowest 5% of requests.'
  async function measure<T>(name: string, fn: (i: number) => Operation) {
    const { results, stats } = await run<T>(
      name,
      Array.from({ length: calls }, (_, i) => fn(i)),
      workers,
    )
    out[name] = stats
    return results
  }

  const orders = structuredClone(state.orders)
  if (nested) {
    const rules = state.rules.filter((r) => ['order.query', 'order.cancel'].includes(r.id))
    assert.equal(rules.length, 2)
    for (const rule of rules) {
      const edit = rule.id === 'order.cancel' ? { parentId: 'order.query' } : { priority: 65 }
      assert.deepEqual(await post('/rules', { ...rule, ...edit }), { ok: true, id: rule.id })
    }
  }
  const previews = await run<{ intent: Intent }>(
    'warmup',
    Array.from({ length: warmup }, () => ({
      path: '/preview',
      body: { agentId: 'mia', text: '查询昨天的订单' },
    })),
    1,
    false,
  )
  for (const { intent } of previews.results) {
    assert.equal(intent.type, 'order.query')
    assert.equal(intent.entities.orderId, 'SC20260518')
  }
  const sessions = await measure<Session>('create', (i) => ({
    path: '/sessions',
    body: { agentId: 'mia', name: '负载测试' + i },
  }))
  unique(sessions, 'created session')
  const live = unique(state.sessions, 'session')
  assert.equal(live.size, calls)
  for (const [i, s] of sessions.entries()) {
    assert.equal(s.name, '负载测试' + i)
    assert.equal(s.agentId, 'mia')
    assert.equal(s.status, 'active')
    assert.equal(s.messages.length, 0)
    assert.equal(s.intents.length, 0)
    assert.equal(live.get(s.id)?.name, s.name)
  }

  const drafts = await measure<{ intent: Intent }>('partial', (i) => ({
    path: '/sessions/' + sessions[i].id + '/partial',
    body: { text: '帮我查一下昨天的订单' },
  }))
  assert.equal(state.tasks.length, 0)
  for (const [i, { intent }] of drafts.entries()) {
    const s = live.get(sessions[i].id)!
    assert.equal(s.messages.length, 0)
    assert.equal(s.intents.length, 1)
    assert.equal(s.intents[0].id, intent.id)
    assert.equal(intent.type, 'order.query')
    assert.equal(intent.status, 'provisional')
    assert.deepEqual(intent.preview, { orderId: 'SC20260518', status: '未发货' })
  }

  const responses = await measure('messages', (i) => ({
    path: '/sessions/' + sessions[i].id + '/messages',
    body: { text },
  }))
  for (const data of responses) assert.deepEqual(data, { ok: true })
  const final = unique(state.sessions, 'final session')
  assert.equal(final.size, calls)
  unique(
    state.sessions.flatMap((s) => s.messages),
    'message',
  )
  unique(
    state.sessions.flatMap((s) => s.intents),
    'intent',
  )
  unique(state.tasks, 'task')
  const byIntent = new Map(state.tasks.map((task) => [task.intentId, task]))
  assert.equal(state.tasks.length, calls * (nested ? 3 : 1))
  assert.equal(byIntent.size, state.tasks.length)
  for (const [i, { id, name }] of sessions.entries()) {
    const s = final.get(id)!
    assert.equal(s.name, name)
    assert.equal(s.messages.length, 2)
    assert.equal(s.messages[0].text, text)
    assert.equal(s.intents.length, nested ? 3 : 1)
    const [parent, child, other] = s.intents
    assert.equal(parent.id, drafts[i].intent.id)
    const read = byIntent.get(parent.id)!
    verifyOrder(s, 0, read, nested ? 'SC20260518' : 'SC20260519')
    if (!nested) continue
    assert.equal(child.parentIntentId, parent.id)
    const cancel = byIntent.get(child.id)!
    const knowledge = byIntent.get(other.id)!
    for (const [intent, task, type, status, attempts] of [
      [child, cancel, 'order.cancel', 'waiting_approval', 0],
      [other, knowledge, 'knowledge.query', 'completed', 1],
    ] as const) {
      assert.equal(intent.messageId, s.messages[0].id)
      assert.equal(intent.type, type)
      assert.equal(intent.status, status)
      assert.equal(task.sessionId, id)
      assert.equal(task.capabilityId, type)
      assert.equal(task.status, status)
      assert.equal(task.attempts, attempts)
      assert.ok(!task.error)
    }
    assert.equal(cancel.input.orderId, 'SC20260518')
    assert.equal(cancel.dependsOn, read.id)
    assert.equal(cancel.approval, true)
    assert.equal(cancel.result, undefined)
    assert.match((knowledge.result as { message: string }).message, /9:00.*21:00/)
    assert.match(s.messages[1].text, /未发货[\s\S]+审批[\s\S]+9:00.*21:00/)
  }
  assert.deepEqual(state.orders, orders)
  if (nested) out.nested = { turns: calls, completed: calls * 2, waitingApproval: calls }
  out.verified = state.tasks.length
  return out
})
console.log(JSON.stringify(output))
