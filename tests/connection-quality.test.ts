import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import type { Comparison } from '../quality.ts'
import type { ReleaseCheck } from '../release.ts'
import type { Capability, Connection, Evaluation, State } from '../shared.ts'
import { planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import { buildTurns, problemTurn, turnStatus } from '../turns.ts'
import { credential, environment } from './httpFixture.ts'

const cap: Capability = {
  id: 'stock',
  name: '库存查询',
  kind: 'http',
  method: 'GET',
  risk: 'low',
  description: '',
  connectionId: 'shop',
  enabled: true,
  url: 'stock',
  timeoutMs: 2000,
}
const rule = {
  id: 'stock.query',
  name: '库存',
  type: 'stock.query',
  capabilityId: cap.id,
  keywords: ['查库存'],
  priority: 100,
  enabled: true,
  risk: 'low' as const,
}
const sample = { id: 'inventory', agentId: 'mia', text: '查库存', expected: rule.type }

test('缺少连接器或协议不匹配时，预览不得放行已授权的能力', () => {
  const state = seed(false)
  state.capabilities.push(cap)
  state.rules.push(rule)
  state.agents[0].capabilityIds.push(cap.id)
  const plan = () => planTurn(state, sample.agentId, sample.text)[0]
  assert.equal(plan().intent.status, 'blocked')
  assert.match(plan().intent.reason!, /连接/)
  assert.deepEqual(plan().calls, [])
  state.connections = [
    {
      id: 'shop',
      name: '门店',
      kind: 'mcp',
      auth: 'none',
      url: 'https://service.example/rpc',
      enabled: true,
    },
  ]
  assert.equal(plan().intent.status, 'blocked')
  assert.deepEqual(plan().calls, [])
})

test('停用连接器阻断正式回归、版本和上线门禁，恢复后可通过，改地址或轮换密钥使报告失效', async (t) => {
  const env = await environment(t)
  const { admin } = env
  const op = await env.account('operator')
  let calls = 0
  const server = createServer((_req, res) => {
    calls++
    res.end()
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/shop'
  const c: Connection = { id: 'shop', name: '门店', kind: 'http', url, auth: 'none', enabled: true }
  const initial: State = await admin.call('/state')
  const agent = initial.agents[0]
  await admin.call('/connections', c)
  await admin.call('/capabilities', cap)
  await op.call('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, cap.id] })
  await op.call('/rules', rule)
  await op.call('/evaluations', sample)
  const evaluate = async (args = {}) => {
    const rows: Evaluation[] = await op.call('/evaluations/run', args)
    return rows.find((row) => row.id === sample.id)!.passed
  }
  const compare = (): Promise<Comparison> =>
    op.call('/quality/compare', { policy: { ...initial.policy, approval: 'all' } })
  const gates = async (report: Comparison) => {
    const { checks }: { checks: ReleaseCheck[] } = await op.call('/quality/release/check', {
      reportId: report.id,
    })
    return Object.fromEntries(checks.map((check) => [check.key, check.passed]))
  }
  const preview = () => op.call('/preview', { agentId: sample.agentId, text: sample.text })
  const sandbox = { tools: { stock: { kind: 'success', result: { message: '模拟库存' } } } }
  assert.equal(await evaluate(), true)
  const original = await compare()
  assert.equal((await gates(original)).fresh, true)
  await admin.call('/connections', { ...c, enabled: false })
  await env.reopenWorkspace()
  const disabled = await preview()
  assert.equal(disabled.intent.status, 'blocked')
  assert.match(disabled.intent.reason, /停用/)
  assert.equal(await evaluate(), false)
  assert.equal(await evaluate({ sandbox }), false)
  await op.call('/versions', { note: '连接器停用' }, 400)
  const report = await compare()
  const row = report.rows.find((row) => row.id === sample.id)!
  assert.equal(row.candidate.status, 'blocked')
  assert.deepEqual(row.candidate.calls, [])
  assert.equal(report.next.blocked, 1)
  const rejected = await gates(original)
  assert.equal(rejected.fresh, false)
  assert.equal(rejected.regression, false)
  await op.call('/quality/apply', { id: original.id }, 409)

  await admin.call('/connections', c)
  assert.equal((await preview()).intent.status, 'matched')
  assert.equal(await evaluate(), true)
  assert.equal(await evaluate({ sandbox }), true)
  assert.equal((await gates(original)).fresh, true)
  await op.call('/versions', { note: '连接器恢复' })
  await admin.call('/connections', { ...c, url: url + '/new' })
  const moved = await gates(original)
  assert.equal(moved.regression, true)
  assert.equal(moved.fresh, false)
  await op.call('/quality/apply', { id: original.id }, 409)

  const key = credential()
  const authenticated = { ...c, auth: 'bearer' }
  await admin.call('/connections', { ...authenticated, secret: key })
  const secured = await compare()
  for (const secret of [key, env.store.state.connections![0].secret!, url])
    assert.ok(!JSON.stringify(secured).includes(secret))
  await env.reopenWorkspace()
  assert.equal((await gates(secured)).fresh, true)
  await admin.call('/connections', { ...authenticated, secret: credential() })
  assert.equal((await gates(secured)).fresh, false)
  await op.call('/quality/apply', { id: secured.id }, 409)
  await op.call('/quality/apply', { id: (await compare()).id })
  assert.equal(env.store.state.tasks.length, 0)
  assert.equal(calls, 0)
})

test('沙盒缺少模型回复归入异常轮次，保留失败意图或事件即可识别，成功回复不误判', async (t) => {
  const env = await environment(t)
  const { admin } = env
  const state: State = await admin.call('/state')
  const base = { x: 0, y: 0, label: '模型节点' }
  const flow = {
    id: 'model-flow',
    name: '模型回复',
    enabled: true,
    nodes: [
      { ...base, id: 'trigger', type: 'trigger', value: '*' },
      { ...base, id: 'model', type: 'model', value: 'chat' },
    ],
    edges: [{ id: '1', source: 'trigger', target: 'model' }],
  }
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...state.agents[0], flowId: flow.id })
  async function send(model?: string) {
    const { id } = await admin.call(
      '/sessions',
      { agentId: 'mia', simulation: { delayMs: 0, fail: false, sandbox: { tools: {}, model } } },
      201,
    )
    await admin.call('/sessions/' + id + '/messages', { text: '你喜欢什么颜色' })
    return id
  }
  const failed = await send()
  const success = await send('蓝色')
  await env.reopenWorkspace()
  const turns = buildTurns(await admin.call('/state'))
  const missing = turns.find((t) => t.session.id === failed)!
  assert.equal(missing.intents[0].status, 'failed')
  assert.equal(turnStatus(missing), '异常')
  assert.ok(problemTurn(missing))
  assert.equal(turnStatus({ ...missing, events: [] }), '异常')
  assert.equal(turnStatus({ ...missing, intents: [] }), '异常')
  assert.equal(turnStatus(turns.find((t) => t.session.id === success)!), '已回复')
})
