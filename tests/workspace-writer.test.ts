import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createAuth, tenantCredentials } from '../server/auth.ts'
import { createApp } from '../server/app.ts'
import { openStore } from '../server/store.ts'
import { createRuntime } from '../server/runtime.ts'

function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'sc-writer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return join(root, 'workspace')
}

async function worker(t: TestContext, dir: string) {
  const child = fork(new URL('workspaceWriterChild.ts', import.meta.url), [dir], {
    execArgv: ['--import', 'tsx'],
  })
  const exited = once(child, 'exit')
  async function receive() {
    const [status] = await Promise.race([once(child, 'message'), exited])
    return status
  }
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill()
    await exited
  })
  return { child, exited, receive, opened: await receive() }
}

async function order(t: TestContext, hold = false) {
  const dir = directory(t)
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(String(req.headers['idempotency-key']))
    if (!hold)
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end('{"orderId":"SC20260518","operation":"order.cancel","status":"cancelled"}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const store = openStore(dir, false)
  const { state } = store
  const id = 'warehouse.cancel'
  state.capabilities.push({
    id,
    name: '模拟仓库',
    kind: 'http',
    risk: 'high',
    description: '',
    enabled: true,
    method: 'POST',
    url: 'http://127.0.0.1:' + address.port + '/cancel',
    timeoutMs: 10000,
  })
  state.agents.find((a) => a.id === 'mia')!.capabilityIds.push(id)
  state.rules.find((r) => r.type === 'order.cancel')!.capabilityId = id
  state.sessions.push({
    id: 's',
    name: '模拟',
    status: 'active',
    channel: 'chat',
    agentId: 'mia',
    messages: [],
    intents: [],
    createdAt: 1,
    updatedAt: 1,
  })
  store.save(true)
  function start(db: typeof store) {
    return createRuntime({
      ...db,
      decrypt: () => assert.fail('no secret'),
      generate: async () => assert.fail('unexpected model'),
    })
  }
  const runtime = start(store)
  await runtime.send('s', '取消订单 SC20260518')
  const task = state.tasks[0]
  assert.equal(task.status, 'waiting_approval')
  runtime.close()
  store.close()
  return { dir, requests, task, start, server }
}

test('两进程同时载入同一审批，只有持有工作区的进程能够投递，关闭不会覆盖已完成任务', async (t) => {
  const { dir, requests, task, start } = await order(t)
  const current = openStore(dir, false)
  const live = start(current)
  try {
    const other = await worker(t, dir)
    live.task(task.id, 'approve', 'owner')
    if (other.opened === 'ready') {
      other.child.send('approve')
      assert.equal(await other.receive(), 'approved')
    }
    const until = Date.now() + 5000
    while (
      (current.state.tasks[0].status !== 'completed' ||
        requests.length < (other.opened === 'ready' ? 2 : 1)) &&
      Date.now() < until
    )
      await delay(10)
    if (other.opened === 'ready') other.child.send('stop')
    assert.deepEqual(await other.exited, [0, null])
    t.diagnostic(
      JSON.stringify({ other: other.opened, calls: requests.length, taskKeys: new Set(requests).size }),
    )
    assert.deepEqual(requests, [task.id])
    assert.equal(other.opened, 'busy')
  } finally {
    live.close()
    current.close()
  }
  const reopened = openStore(dir, false)
  try {
    assert.equal(reopened.state.tasks[0].status, 'completed')
    assert.equal(reopened.state.tasks[0].attempts, 1)
    for (const type of ['execution.approved', 'execution.dispatched', 'execution.completed']) {
      assert.equal(reopened.state.events.filter((e) => e.taskId === task.id && e.type === type).length, 1)
    }
    assert.equal(reopened.state.sessions[0].messages.filter((m) => m.role === 'system').length, 1)
  } finally {
    reopened.close()
  }
})

test('进程在仓库收件后退出，工作区可重开，未确认的非幂等订单不能再次派发', async (t) => {
  const { dir, requests, task, start, server } = await order(t, true)
  const first = await worker(t, dir)
  assert.equal(first.opened, 'ready')
  const received = once(server, 'request', { signal: AbortSignal.timeout(10000) })
  first.child.send('approve')
  await received
  first.child.kill('SIGKILL')
  await first.exited
  const store = openStore(dir, false)
  const live = start(store)
  try {
    assert.equal(store.state.tasks[0].status, 'uncertain')
    assert.equal(store.state.tasks[0].attempts, 1)
    assert.throws(() => live.task(task.id, 'retry', 'admin'))
    assert.deepEqual(requests, [task.id])
    assert.equal(store.state.events.filter((e) => e.type === 'execution.dispatched').length, 1)
  } finally {
    live.close()
    store.close()
  }
})

test('旧目录与符号链接共享所有者，其他工作区和只读审计互不影响，初始化失败后可立即重开', async (t) => {
  const dir = directory(t)
  const open = () => createApp({ dataDir: dir, demos: false, detect: false })
  const first = await open()
  const alias = dir + '-alias'
  symlinkSync(dir, alias, 'dir')
  try {
    assert.throws(() => openStore(alias, false), { name: 'WorkspaceInUse' })
    await assert.rejects(open(), { name: 'WorkspaceInUse' })
    const sibling = openStore(dir + '-other', false)
    sibling.close()
    const reader = new DatabaseSync(join(dir, 'studio.sqlite'), { readOnly: true })
    try {
      assert.ok(reader.prepare('SELECT 1 FROM workspace').get())
    } finally {
      reader.close()
    }
  } finally {
    first.close()
  }
  await assert.rejects(
    createApp({
      dataDir: dir,
      detect: false,
      layouts: () => {
        throw Error('layout failed')
      },
    }),
    /layout failed/,
  )
  const reopened = await open()
  reopened.close()
})

test('租户工作区冲突导致平台启动失败时，已打开的其他工作区也释放所有权', async (t) => {
  const dir = directory(t)
  const first = await createApp({ dataDir: dir, detect: false, demos: false })
  first.close()
  const index = new DatabaseSync(join(dir, 'tenants', 'registry.sqlite'))
  index.exec("INSERT INTO registry VALUES('acme','Acme',1,1,0,0)")
  index.close()
  createAuth(join(dir, 'tenants', 'acme'), 'acme', await tenantCredentials('isolated-owner-test')).close()
  const child = openStore(join(dir, 'tenants', 'acme'), false, 'acme')
  try {
    await assert.rejects(createApp({ dataDir: dir, detect: false }), { name: 'WorkspaceInUse' })
    openStore(dir, false).close()
  } finally {
    child.close()
  }
  const restored = await createApp({ dataDir: dir, detect: false })
  assert.ok(restored.resolveTenant('acme'))
  restored.close()
})
