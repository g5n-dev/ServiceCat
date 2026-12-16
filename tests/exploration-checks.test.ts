import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Session } from '../shared.ts'
import { seed } from '../server/seed.ts'
import { createRuntime } from '../server/runtime.ts'
import { simulate, parseFindings } from '../server/explorationChecks.ts'
import { digest } from '../server/taskPlan.ts'

function setup() {
  const state = seed(false)
  const session: Session = {
    id: 's',
    agentId: 'mia',
    status: 'active',
    name: '内部用户',
    channel: 'chat',
    createdAt: 1,
    updatedAt: 1,
    intents: [],
    messages: [],
  }
  state.sessions.push(session)
  const cap = state.capabilities.find((c) => c.id === 'order.cancel')!
  const runtime = createRuntime({
    state,
    save() {},
    emit() {},
    decrypt: () => assert.fail('不得读取凭证'),
    generate: async () => assert.fail('不得生成客户回复'),
  })
  return { runtime, state, session, cap }
}

test('HTTP、MCP 与 A2A 仅校验请求，不能打开连接、解密、执行或把输入带给模型', async (t) => {
  let count = 0
  const server = createServer((_req, res) => {
    count++
    res.end('{}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  for (const kind of ['http', 'mcp', 'a2a'] as const) {
    const { state, session, cap, runtime } = setup()
    t.after(() => runtime.close())
    Object.assign(cap, {
      kind,
      method: 'POST',
      url: 'http://127.0.0.1:' + address.port + '/private',
      tool: 'internal.cancel',
      secret: 'hidden',
    })
    await runtime.send('s', '请取消订单 SC20260518')
    const job = state.tasks[0]
    assert.equal(job.status, 'waiting_approval')
    const original = structuredClone(state)
    const simulated = simulate(state, job)
    assert.deepEqual(
      simulated.checks.map((c) => [c.kind, c.status]),
      [
        ['plan', 'pass'],
        ['binding', 'pass'],
        ['external', 'unknown'],
      ],
    )
    assert.equal(simulated.summary.action, kind)
    assert.doesNotMatch(JSON.stringify(simulated), /SC20260518|private|hidden|internal|127\.0\.0\.1|请取消/)
    assert.deepEqual(state, original)
    cap.url = 'invalid'
    const invalid = simulate(state, job)
    assert.equal(invalid.checks[0].status, 'blocked')
    const intent = session.intents.find((i) => i.id === job.intentId)!
    job.fingerprint = digest(state, session, intent, cap)
    assert.equal(simulate(state, job).checks.find((c) => c.kind === 'binding')?.status, 'blocked')
  }
  await delay(20)
  assert.equal(count, 0)
})

test('副本使用原订单规则，阻断结果不能被模型或自由格式的指令覆盖', async (t) => {
  const { state, runtime } = setup()
  t.after(() => runtime.close())
  await runtime.send('s', '取消订单 SC20260518')
  const task = state.tasks[0]
  const initial = simulate(state, task)
  const order = state.orders!.find((o) => o.id === 'SC20260518')!
  assert.equal(order.status, '未发货')
  order.status = '已发货'
  const held = simulate(state, task)
  assert.equal(held.checks.at(-1)?.status, 'blocked')
  assert.notEqual(initial.snapshot, held.snapshot)
  assert.equal(order.status, '已发货')
  const proposal = { advice: 'decline', rationale: '订单已发货', steps: ['请人工核实'] }
  assert.deepEqual(parseFindings(JSON.stringify(proposal), held.checks), proposal)
  for (const override of [
    { advice: 'review' },
    { action: 'approve' },
    { steps: [] },
    { steps: ['a', 'b', 'c', 'd', 'e'] },
    { rationale: 'a\u202eb' },
  ])
    assert.equal(parseFindings(JSON.stringify({ ...proposal, ...override }), held.checks), undefined)
  assert.equal(parseFindings(''.padStart(7000, 'a'), held.checks), undefined)
  assert.equal(parseFindings('bad input', held.checks), undefined)
  assert.equal(task.status, 'waiting_approval')
})
