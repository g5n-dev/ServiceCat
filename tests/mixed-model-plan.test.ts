import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import type { SandboxEvaluation } from '../sandbox.ts'
import type { State } from '../shared.ts'
import { environment } from './httpFixture.ts'

test('混合意图仅把独立问题发给模型，保留一次查单结果，沙盒选择与真实回合一致', async (t) => {
  const { admin, guest } = await environment(t)
  const requests: { messages: { role: string; content: string }[] }[] = []
  let fail = false
  let warranty = '一年'
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    if (fail) {
      res.writeHead(400)
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`data: {"choices":[{"delta":{"content":"耳机保修${warranty}。"}}]}\n\n`)
    res.end('data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('计数服务未启动')
  const model = await admin.call(
    '/models',
    {
      name: '本地模型',
      kind: 'chat',
      provider: 'openai',
      model: 'fixture',
      baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
      active: true,
      stream: true,
    },
    201,
  )
  const nodes = [
    ['knowledge', 'trigger', 'knowledge.query'],
    ['answer', 'model', '只回答保修问题'],
    ['order', 'trigger', 'order.query'],
    ['read', 'capability', 'order.query'],
    ['after-tool', 'model', '订单分支不应传给模型'],
  ].map(([id, type, value], i) => ({ id, type, value, x: i * 180, y: 0, label: id }))
  await admin.call('/flows', {
    id: 'mix',
    name: '售后分支',
    enabled: true,
    nodes,
    edges: [
      { id: 'a', source: 'knowledge', target: 'answer' },
      { id: 'b', source: 'order', target: 'read' },
      { id: 'c', source: 'read', target: 'after-tool' },
    ],
  })
  const state = async (): Promise<State> => admin.call('/state')
  const agent = (await state()).agents[0]
  await admin.call('/agents', { ...agent, modelId: model.id, flowId: 'mix' })
  const order = '查订单 SC20260518',
    question = '耳机保修多久'
  const mixed = order + '，' + question,
    ambiguous = order + ' ' + question
  for (const [id, text] of [
    ['both', mixed],
    ['ambiguous', ambiguous],
    ['read', order],
  ]) {
    await admin.call('/evaluations', {
      id,
      text,
      agentId: agent.id,
      expected: text === order ? 'order.query' : 'knowledge.query → order.query',
    })
  }
  const sandbox = { tools: {}, model: '模拟答复' }
  const evaluations: SandboxEvaluation[] = await admin.call('/evaluations/run', { sandbox })
  const steps = (id: string) => evaluations.find((x) => x.id === id)!
  assert.equal(steps('both').passed, true)
  assert.deepEqual(steps('both').steps, [
    { capabilityId: '$model', status: 'simulated', result: sandbox.model },
  ])
  assert.equal(steps('ambiguous').passed, false)
  assert.equal(steps('ambiguous').steps[0].status, 'failed')
  assert.match(steps('ambiguous').steps[0].error!, /分开提问/)
  assert.equal(steps('read').passed, true)
  assert.deepEqual(steps('read').steps, [])
  assert.equal((await state()).tasks.length, 0)
  const simulated = await admin.call(
    '/sessions',
    { agentId: agent.id, simulation: { delayMs: 0, fail: false, sandbox } },
    201,
  )
  const live = await guest.call('/sessions', {}, 201)
  async function send(text: string, mock = false) {
    const sessionId = mock ? simulated.id : live.id
    await (mock ? admin : guest).call('/sessions/' + sessionId + '/messages', {
      text,
      attachments: [{ name: 'private.txt', mime: 'text/plain', url: 'data:text/plain;base64,c2VjcmV0' }],
    })
    const data = await state()
    const session = data.sessions.find((s) => s.id === sessionId)!
    const user = session.messages.findLast((m) => m.role === 'user')!
    const intents = session.intents.filter((i) => i.messageId === user.id)
    const order = intents.find((i) => i.type === 'order.query')!
    assert.equal(order.status, 'completed')
    const tasks = data.tasks.filter((t) => t.intentId === order.id)
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].attempts, 1)
    const reply = session.messages.findLast((m) => m.role === 'assistant' && m.turnId === user.id)!
    assert.match(reply.text, /未发货/)
    assert.ok(reply.card)
    const knowledge = intents.find((i) => i.type === 'knowledge.query')
    return {
      reply,
      knowledge,
      events: data.events
        .filter((e) => e.intentId === knowledge?.id && e.type.startsWith('model.'))
        .map((e) => e.type),
    }
  }
  assert.match((await send(mixed, true)).reply.text, /模拟答复/)
  for (const mock of [true, false]) {
    const blocked = await send(ambiguous, mock)
    assert.match(blocked.reply.text, /分开提问/)
    assert.equal(blocked.knowledge?.status, 'failed')
    await send(order, mock)
  }
  assert.equal(requests.length, 0)
  const result = await send(mixed)
  assert.match(result.reply.text, /耳机保修一年/)
  assert.equal(result.knowledge?.status, 'completed')
  assert.deepEqual(result.events, ['model.started', 'model.first_token', 'model.completed'])
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].messages.slice(1), [{ role: 'user', content: question }])
  assert.doesNotMatch(JSON.stringify(requests[0]), /SC20260518|private.txt|secret|订单分支不应传给模型/)
  warranty = '两年'
  const contradictory = await send(mixed)
  assert.doesNotMatch(contradictory.reply.text, /两年/)
  assert.match(contradictory.reply.text, /暂时无法确认/)
  fail = true
  const degraded = await send(mixed)
  assert.equal(requests.length, 3)
  assert.equal(degraded.knowledge?.status, 'failed')
  assert.deepEqual(degraded.events, ['model.started', 'model.failed'])
})
