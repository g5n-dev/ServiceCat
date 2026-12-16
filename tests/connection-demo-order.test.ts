import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { environment } from './httpFixture.ts'

test('真实连接器、嵌套工作流与沙盒须追问演示单号，显式订单和纯内建仍可用', async (t) => {
  const env = await environment(t)
  const { admin, guest, store } = env
  const hits: string[] = []
  const server = createServer((req, res) => {
    const uri = new URL(req.url!, 'http://127.0.0.1')
    hits.push(uri.pathname + '?' + uri.searchParams.get('orderId'))
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"message":"receipt"}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await admin.call('/connections', {
    id: 'orders',
    name: '演示',
    kind: 'http',
    enabled: true,
    auth: 'none',
    url: 'http://127.0.0.1:' + address.port + '/store',
  })
  await admin.call('/capabilities', {
    id: 'real.lookup',
    name: '外部查询',
    description: '',
    kind: 'http',
    connectionId: 'orders',
    risk: 'low',
    enabled: true,
    method: 'GET',
    timeoutMs: 3000,
    url: '/lookup/{{orderId}}',
  })
  const agent = {
    ...store.state.agents[0],
    capabilityIds: [...store.state.agents[0].capabilityIds, 'real.lookup'],
  }
  await admin.call('/agents', agent)
  const rule = store.state.rules.find((r) => r.type === 'order.query')!

  const send = async (text: string, id?: string) => {
    const key = id || (await guest.call('/sessions', {}, 201)).id
    await guest.call('/sessions/' + key + '/messages', { text })
    return env.store.getSession(key)!
  }
  const yesterday = '帮我查一下昨天的订单'
  const demo = await send(yesterday)
  assert.equal(demo.intents[0].entities.orderId, 'SC20260518')
  assert.equal(demo.intents[0].status, 'completed')
  await admin.call('/rules', { ...rule, capabilityId: 'real.lookup' })
  await env.reopenWorkspace()
  const inherited = await send('再查一下订单', demo.id)
  assert.equal(inherited.intents.at(-1)!.status, 'missing')
  const direct = await send(yesterday)
  assert.equal(direct.intents[0].status, 'missing')
  assert.equal(direct.intents[0].entities.orderId, undefined)
  assert.match(direct.messages.at(-1)!.text, /订单号/)
  const mixed = await send('帮我查询昨天的订单，没发货就取消')
  assert.equal(mixed.intents.length, 2)
  assert.ok(mixed.intents.every((i) => i.status === 'missing' && !i.entities.orderId))
  assert.equal(env.store.state.tasks.length, 1)
  const simulation = {
    delayMs: 0,
    fail: false,
    sandbox: { tools: { 'real.lookup': { kind: 'success', result: { message: '模拟订单' } } } },
  }
  const simulated = await admin.call('/sessions', { agentId: agent.id, simulation }, 201)
  await admin.call('/sessions/' + simulated.id + '/messages', { text: yesterday })
  assert.equal(env.store.getSession(simulated.id)!.intents[0].status, 'missing')
  assert.equal(env.store.state.tasks.length, 1)
  assert.deepEqual(hits, [])
  const provided = await send('SC20260518', direct.id)
  assert.equal(provided.intents.at(-1)!.status, 'completed')
  await send('再查一下订单', direct.id)
  await send('查昨天的订单 SC20260519')
  const expected = ['SC20260518', 'SC20260518', 'SC20260519'].map((id) => '/store/lookup/' + id + '?' + id)
  assert.deepEqual(hits, expected)
  await admin.call('/rules', rule)
  const nodes = [
    ['trigger', 'order.query'],
    ['capability', 'order.query'],
    ['capability', 'real.lookup'],
    ['reply', '{{result}}'],
  ].map(([type, value], i) => ({ id: 'n' + i, type, value, x: i * 200, y: 0, label: value }))
  const edges = nodes.slice(1).map((node, i) => ({ id: 'e' + i, source: nodes[i].id, target: node.id }))
  await admin.call('/flows', { id: 'nested', name: '嵌套', enabled: true, nodes, edges })
  await admin.call('/agents', { ...agent, flowId: 'nested' })

  const nested = await send(yesterday)
  assert.equal(nested.intents[0].status, 'missing')
  assert.ok(!env.store.state.tasks.some((j) => j.sessionId === nested.id))
  assert.deepEqual(hits, expected)
  await send('SC20260519', nested.id)
  assert.deepEqual(hits, [...expected, expected[2]])
})
