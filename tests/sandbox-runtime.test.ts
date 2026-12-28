import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import type { Sandbox } from '../sandbox.ts'
import type { Capability, Session } from '../shared.ts'
import { createRuntime } from '../server/runtime.ts'
import { openStore } from '../server/store.ts'

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-sandbox-runtime-'))
  const calls = { decrypt: 0, generate: 0, requests: [] as string[] }
  const peer = createServer((req, res) => {
    calls.requests.push(req.method + ' ' + req.url!.split('?')[0])
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: '本机服务实测回复' }))
  })
  peer.listen(0, '127.0.0.1')
  await once(peer, 'listening')
  const baseUrl = 'http://127.0.0.1:' + (peer.address() as AddressInfo).port
  function open() {
    const store = openStore(dir, false)
    const runtime = createRuntime({
      ...store,
      decrypt() {
        calls.decrypt++
        return 'synthetic-key'
      },
      async generate() {
        calls.generate++
        const response = await fetch(baseUrl + '/model', { method: 'POST' })
        const { message } = await response.json()
        return { text: message, inputTokens: 5, outputTokens: 4 }
      },
    })
    return {
      store,
      runtime,
      close() {
        runtime.close()
        store.close()
      },
    }
  }
  let current = open()
  t.after(() => {
    current.close()
    peer.closeAllConnections()
    peer.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { state } = current.store
  const cap: Capability = {
    id: 'lookup',
    name: '检索服务',
    description: '检索商品',
    enabled: true,
    risk: 'low',
    kind: 'http',
    method: 'GET',
    url: baseUrl + '/lookup',
    timeoutMs: 3000,
    body: '{"text":"{{text}}"}',
    secret: 'encrypted',
  }
  state.agents[0].capabilityIds.push(cap.id)
  state.capabilities.push(cap)
  state.rules.push({
    id: 'r',
    type: 'product.lookup',
    name: '检索商品',
    keywords: ['检索'],
    enabled: true,
    risk: 'low',
    priority: 100,
    capabilityId: cap.id,
  })
  current.store.save(true)
  return {
    dir,
    cap,
    baseUrl,
    calls,
    get state() {
      return current.store.state
    },
    get runtime() {
      return current.runtime
    },
    restart() {
      current.close()
      current = open()
    },
    session(id: string, sandbox?: Sandbox, delayMs = 0) {
      const session: Session = {
        id,
        name: id,
        agentId: 'mia',
        channel: 'chat',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
        intents: [],
        status: 'active',
        simulation: { delayMs, fail: false, sandbox },
        ...(sandbox && { sandboxOrders: structuredClone(current.store.state.orders) }),
      }
      current.store.startSession(session)
      return session
    },
    assertIsolated() {
      assert.deepEqual(calls, { decrypt: 0, generate: 0, requests: [] })
    },
  }
}

const result = { message: '模拟库存 42 件' }
const success: Sandbox = { tools: { lookup: { kind: 'success', result } } }

test('沙盒 GET 处理成功、失败、超时和漏配，重启后重试仍不解密、不发请求，普通会话正常调用', async (t) => {
  const f = await fixture(t)
  const s = f.session('mock', success)
  await f.runtime.send(s.id, '检索商品')
  assert.equal(s.messages.at(-1)?.text, result.message)
  assert.deepEqual(f.state.tasks[0].result, result)
  assert.equal(f.state.tasks[0].sandbox, true)
  const failures: [string, Sandbox, RegExp][] = [
    ['missing', { tools: {} }, /沙盒未配置模拟数据 · lookup/],
    ['failure', { tools: { lookup: { kind: 'failure', error: '库存不足' } } }, /沙盒模拟失败 · 库存不足/],
    ['business', { tools: { lookup: { kind: 'success', result: { ok: false } } } }, /接口返回业务失败/],
    ['timeout', { tools: { lookup: { kind: 'timeout' } } }, /沙盒模拟超时 · lookup/],
  ]
  for (const [id, sandbox, reason] of failures) {
    const session = f.session(id, sandbox)
    await f.runtime.send(id, '检索商品')
    const job = f.state.tasks[0]
    assert.equal(job.status, 'failed')
    assert.equal(job.attempts, 1)
    assert.match(job.error!, reason)
    assert.match(session.messages.at(-1)!.text, reason)
  }
  f.restart()
  const timeout = f.state.tasks[0]
  f.runtime.task(timeout.id, 'retry', 'admin')
  await tick()
  assert.equal(timeout.attempts, 2)
  assert.equal(timeout.status, 'failed')
  assert.match(timeout.error!, /沙盒模拟超时/)
  assert.ok(f.state.events.some((e) => e.type === 'task.control'))
  assert.ok(f.state.events.every((e) => e.data.sandbox === true))
  f.assertIsolated()
  const live = f.session('live')
  await f.runtime.send(live.id, '检索商品')
  assert.equal(live.messages.at(-1)!.text, '本机服务实测回复')
  assert.equal(f.state.tasks[0].sandbox, undefined)
  assert.deepEqual(f.calls, { decrypt: 1, generate: 0, requests: ['GET /lookup'] })
})

test('沙盒仍执行参数、Schema、授权及审批检查，重试不能跳过验证或切换到真实服务', async (t) => {
  const f = await fixture(t)
  const s = f.session('mock', success)
  f.cap.body = '{"text":"{{missing}}"}'
  await f.runtime.send(s.id, '检索商品')
  const invalid = f.state.tasks[0]
  assert.equal(invalid.attempts, 0)
  assert.match(invalid.error!, /缺少参数/)
  f.runtime.task(invalid.id, 'retry')
  await tick()
  assert.equal(invalid.status, 'failed')
  assert.match(invalid.error!, /缺少参数/)
  f.cap.body = '{}'
  f.cap.schema = '{"type":"object","required":["text"]}'
  await f.runtime.send(s.id, '检索商品')
  assert.match(f.state.tasks[0].error!, /Schema/)
  delete f.cap.schema
  f.cap.method = 'POST'
  await f.runtime.send(s.id, '检索商品')
  const revoked = f.state.tasks[0]
  assert.equal(revoked.status, 'waiting_approval')
  const agent = f.state.agents[0]
  agent.capabilityIds = agent.capabilityIds.filter((id) => id !== f.cap.id)
  f.runtime.task(revoked.id, 'approve')
  await tick()
  assert.match(revoked.error!, /授权已变更/)
  agent.capabilityIds.push(f.cap.id)
  await f.runtime.send(s.id, '检索商品')
  const pending = f.state.tasks[0]
  delete s.simulation!.sandbox
  f.restart()
  f.runtime.task(pending.id, 'approve')
  await tick()
  assert.equal(f.state.tasks[0].status, 'failed')
  assert.match(f.state.tasks[0].error!, /授权已变更/)
  f.assertIsolated()
})

for (const kind of ['http', 'mcp', 'a2a'] as const)
  test('沙盒 ' + kind + ' 审批后从排队、执行中两次重启恢复，仍仅返回模拟结果', async (t) => {
    const f = await fixture(t)
    f.cap.kind = kind
    f.cap.method = 'POST'
    if (kind === 'mcp') f.cap.tool = 'lookup'
    const s = f.session(kind, success, 30)
    await f.runtime.send(s.id, '检索商品')
    const job = f.state.tasks[0]
    assert.equal(job.status, 'waiting_approval')
    assert.equal(job.safe, false)
    f.runtime.task(job.id, 'approve', 'admin')
    assert.equal(job.status, 'queued')
    f.restart()
    await Promise.resolve()
    assert.equal(f.state.tasks[0].status, 'running')
    f.restart()
    const recovered = f.state.tasks[0]
    const deadline = Date.now() + 2500
    while (['queued', 'running'].includes(recovered.status) && Date.now() < deadline) await delay(5)
    assert.equal(recovered.status, 'completed')
    assert.equal(recovered.attempts, 2)
    assert.deepEqual(recovered.result, result)
    assert.equal(f.state.sessions[0].messages.at(-1)?.text, result.message)
    assert.equal(f.state.events.filter((e) => e.type === 'execution.completed').length, 1)
    assert.ok(f.state.events.every((e) => e.data.sandbox === true))
    f.assertIsolated()
  })

test('沙盒订单独立，完成事件拒写时回滚，重新审批后仅本会话查询和预取可见', async (t) => {
  const f = await fixture(t)
  const s = f.session('mock', { tools: {} })
  f.session('other', { tools: {} })
  const original = structuredClone(f.state.orders)
  await f.runtime.send(s.id, '取消订单 SC20260518')
  const job = f.state.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  const db = new DatabaseSync(join(f.dir, 'studio.sqlite'))
  try {
    db.exec(`CREATE TRIGGER fail_completion BEFORE INSERT ON events
    WHEN json_extract(NEW.body,'$.type')='execution.completed'
    BEGIN SELECT RAISE(ABORT,'test_terminal_write_failed'); END`)
    f.runtime.task(job.id, 'approve', 'admin')
    await tick()
    db.exec('DROP TRIGGER fail_completion')
  } finally {
    db.close()
  }
  assert.equal(job.status, 'failed')
  assert.match(job.error!, /已回滚/)
  assert.deepEqual(s.sandboxOrders, original)
  assert.deepEqual(f.state.orders, original)
  f.restart()
  assert.deepEqual(f.state.sessions.find((x) => x.id === s.id)?.sandboxOrders, original)
  f.runtime.task(job.id, 'retry', 'admin')
  assert.equal(f.state.tasks[0].status, 'waiting_approval')
  f.runtime.task(job.id, 'approve', 'admin')
  await tick()
  assert.equal(f.state.tasks[0].status, 'completed')
  f.restart()
  f.session('real')
  for (const id of ['mock', 'other', 'real']) {
    const text = '查订单 SC20260518'
    const status = id === 'mock' ? '已取消' : '未发货'
    assert.deepEqual(f.runtime.partial(id, text)?.preview, { orderId: 'SC20260518', status })
    await f.runtime.send(id, text)
    assert.match(f.state.sessions.find((x) => x.id === id)!.messages.at(-1)!.text, new RegExp(status))
  }
  assert.deepEqual(f.state.orders, original)
  f.assertIsolated()
})

test('沙盒模型节点无需真实配置，漏配时明确失败，普通模型调用照常计费', async (t) => {
  const f = await fixture(t)
  const base = { x: 0, y: 0, label: '' }
  f.state.agents[0].flowId = 'model-flow'
  f.state.flows.push({
    id: 'model-flow',
    name: '模型回复',
    enabled: true,
    nodes: [
      { ...base, id: 'start', type: 'trigger', value: '*' },
      { ...base, id: 'reply', type: 'model', value: 'chat' },
    ],
    edges: [{ id: '1', source: 'start', target: 'reply' }],
  })
  const mock = f.session('mock', { tools: {}, model: '模拟回复' })
  await f.runtime.send(mock.id, '你喜欢什么颜色')
  assert.equal(mock.messages.at(-1)?.text, '模拟回复')
  assert.equal(mock.intents.at(-1)?.status, 'completed')
  f.state.models.push({
    id: 'chat',
    name: '模型',
    provider: 'openai',
    model: 'chat',
    kind: 'chat',
    baseUrl: f.baseUrl,
    active: true,
    hasKey: false,
    maxTokens: 64,
    timeoutMs: 3000,
    stream: false,
  })
  const missing = f.session('missing', { tools: {} })
  await f.runtime.send(missing.id, '你喜欢什么颜色')
  assert.match(missing.messages.at(-1)!.text, /沙盒未配置模拟模型回复/)
  assert.equal(missing.intents.at(-1)?.status, 'failed')
  assert.deepEqual(
    f.state.events.filter((e) => e.type.startsWith('model.')).map((e) => e.type),
    ['model.simulated', 'model.simulation_failed'],
  )
  assert.deepEqual(f.state.modelUsage, [])
  f.assertIsolated()
  const live = f.session('live')
  await f.runtime.send(live.id, '你喜欢什么颜色')
  assert.equal(live.messages.at(-1)?.text, '本机服务实测回复')
  assert.equal(f.state.modelUsage?.length, 1)
  assert.deepEqual(f.calls, { decrypt: 0, generate: 1, requests: ['POST /model'] })
})
