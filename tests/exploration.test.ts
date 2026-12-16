import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import express from 'express'
import type { ExplorationConfig, ExplorationResult, ExplorationView } from '../exploration.ts'
import type { State } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

const path = '/exploration'
const detail = (id: string) => path + '/' + id
const findings = { advice: 'review', rationale: '请人工核对', steps: ['核实订单', '复查'] }

async function fixture(t: TestContext) {
  const env = await environment(t)
  const { admin, guest } = env
  const requests: { model: string; options: { num_predict: number }; messages: unknown[] }[] = []
  const upstream = { status: 200, content: JSON.stringify(findings), wait: Promise.resolve() }
  function holdResponse() {
    let release!: () => void
    upstream.wait = new Promise<void>((resolve) => {
      release = resolve
    })
    return release
  }
  const server = express()
    .use(express.json())
    .post('/api/chat', async (req, res) => {
      requests.push(req.body)
      await upstream.wait
      if (upstream.status !== 200) return res.status(upstream.status).json({ error: 'UPSTREAM_PRIVATE' })
      res.json({
        message: { role: 'assistant', content: upstream.content },
        done: true,
        prompt_eval_count: 31,
        eval_count: 9,
      })
    })
    .listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const baseUrl = 'http://127.0.0.1:' + address.port
  // The live conversation must keep using local rules.
  const { id: modelId } = await admin.call(
    '/models',
    {
      provider: 'ollama',
      kind: 'chat',
      model: 'local-review',
      name: '本地探索',
      baseUrl,
      active: false,
      stream: false,
      maxTokens: 4096,
    },
    201,
  )
  const config = (dailyLimit = 10) => ({ enabled: true, modelId, dailyLimit, revision: 0 })
  const state = (): Promise<State> => admin.call('/state')
  const read = async (id: string) => ((await admin.call(detail(id))) as ExplorationView).result
  async function finished(id: string): Promise<ExplorationResult> {
    const deadline = performance.now() + 5000
    for (;;) {
      const result = await read(id)
      if (result && result.status !== 'running') return result
      assert.ok(performance.now() < deadline, '探索未在时限内结束')
      await delay(10)
    }
  }
  async function pending(sandbox = false) {
    const client = sandbox ? admin : guest
    const options = sandbox
      ? { agentId: 'mia', simulation: { delayMs: 0, fail: false, sandbox: { tools: {} } } }
      : {}
    const { id } = await client.call('/sessions', options, 201)
    await client.call('/sessions/' + id + '/messages', {
      text: '私密备注青芒 13800001111 取消订单 SC20260518',
    })
    const task = (await state()).tasks.find(
      (job) => job.sessionId === id && job.capabilityId === 'order.cancel',
    )
    assert.ok(task)
    assert.equal(task.status, 'waiting_approval')
    assert.equal(task.attempts, 0)
    return task
  }
  return {
    ...env,
    baseUrl,
    config,
    modelId,
    state,
    pending,
    requests,
    upstream,
    read,
    finished,
    holdResponse,
  }
}

test('探索默认关闭，配置及任务接口仅管理员可用，模型、日限、版本和租户独立校验', async (t) => {
  const { admin, account, guest, browser, pending, config, baseUrl, requests } = await fixture(t)
  const initial: ExplorationConfig = await admin.call(path)
  assert.equal(initial.enabled, false)
  assert.equal(initial.revision, 0)
  assert.equal(initial.used, 0)
  const { id } = await pending()
  for (const client of [guest, await account('agent'), await account('operator')]) {
    await client.call(path, undefined, 403)
    await client.call(path, config(), 403)
    await client.call(detail(id), undefined, 403)
    await client.call(detail(id), {}, 403)
  }
  const audio = await admin.call(
    '/models',
    { name: '语音', model: 'local-asr', kind: 'asr', provider: 'openai', baseUrl, active: false },
    201,
  )
  for (const dailyLimit of [0, 1.5, 101]) await admin.call(path, config(dailyLimit), 400)
  for (const modelId of ['', 'missing', audio.id]) await admin.call(path, { ...config(), modelId }, 400)
  assert.deepEqual(await admin.call(path), initial)
  const saved = await admin.call(path, config(100))
  assert.deepEqual(saved, { ...config(100), revision: 1, used: 0 })
  await admin.call(path, config(1), 409)
  assert.deepEqual(await admin.call(path), saved)
  const password = credential()
  await admin.call('/tenants', { slug: 'branch', name: '分店', password }, 201)
  const branch = browser(false, 'branch')
  await branch.call('/auth/login', { name: 'admin', password })
  assert.deepEqual(await branch.call(path), initial)
  await branch.call(path, config(), 400)
  await branch.call(detail(id), undefined, 404)
  await branch.call(detail(id), {}, 404)
  assert.equal(requests.length, 0)
})

test('自动探索只处理新待审批任务，隔离沙盒并限制模型输入和输出，单独记账且不自动执行', async (t) => {
  const {
    admin,
    guest,
    account,
    state,
    config,
    modelId,
    pending,
    requests,
    read,
    finished,
    reopenWorkspace,
  } = await fixture(t)
  const old = await pending()
  assert.equal(await read(old.id), null)
  await admin.call(path, config())
  const sandbox = await pending(true)
  const live = await pending()
  const result = await finished(live.id)
  assert.equal(result.status, 'ready')
  assert.equal(result.source, 'auto')
  assert.equal(result.taskId, live.id)
  assert.deepEqual(result.findings, findings)
  assert.ok(result.checks.some((check) => check.kind === 'order' && check.status === 'pass'))
  assert.deepEqual(result.usage, { input: 31, output: 9, total: 40 })
  assert.equal(await read(old.id), null)
  assert.equal(await read(sandbox.id), null)
  await admin.call(detail(sandbox.id), {}, 409)
  assert.equal(requests.length, 1)
  const [request] = requests
  assert.equal(request.model, 'local-review')
  assert.ok(request.options.num_predict > 0 && request.options.num_predict <= 512)
  const prompt = JSON.stringify(request.messages)
  assert.match(prompt, /order\.cancel/)
  assert.match(prompt, /high/)
  assert.match(prompt, /未发货/)
  const sent = JSON.stringify(request)
  assert.doesNotMatch(sent, /SC20260518|青芒|私密备注|13800001111|上海市徐汇区/)
  for (const id of [live.id, live.sessionId]) assert.ok(!sent.includes(id))
  const before = await state()
  assert.ok(!Object.hasOwn(before, 'exploration'))
  assert.ok(before.tasks.every((job) => job.status === 'waiting_approval' && job.attempts === 0))
  assert.equal(before.orders?.find((order) => order.id === 'SC20260518')?.status, '未发货')
  const usage = before.events.filter((e) => e.type === 'model.completed' && e.data.scene === 'exploration')
  assert.equal(usage.length, 1)
  assert.equal(usage[0].data.modelId, modelId)
  assert.equal(usage[0].data.totalTokens, 40)
  for (const client of [guest, await account('operator')]) {
    assert.doesNotMatch(JSON.stringify(await client.call('/state')), /请人工核对|核实订单/)
  }
  const saved = await admin.call(path)
  assert.equal(saved.used, 1)
  await reopenWorkspace()
  assert.deepEqual(await admin.call(path), saved)
  assert.deepEqual(await read(live.id), result)
  assert.deepEqual(await admin.call(detail(live.id), {}), { result })
  assert.equal(await read(old.id), null)
  assert.equal(requests.length, 1)
  await admin.call('/tasks/' + live.id + '/approve', {})
  const after = await state()
  assert.equal(after.tasks.find((job) => job.id === live.id)?.attempts, 1)
  assert.equal(after.orders?.find((order) => order.id === 'SC20260518')?.status, '已取消')
})

test('存量手动探索并发去重，UTC 午夜重置日限，重启不会释放已用额度', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 4, 15, 23, 59, 59) })
  const { admin, config, pending, finished, requests, read, reopenWorkspace, holdResponse } = await fixture(t)
  const first = await pending()
  const next = await pending()
  await admin.call(path, config(1))
  const release = holdResponse()
  try {
    const runs: ExplorationView[] = await Promise.all([1, 2, 3].map(() => admin.call(detail(first.id), {})))
    assert.ok(runs.every(({ result }) => result?.taskId === first.id && result.status === 'running'))
    assert.equal((await admin.call(path)).used, 1)
  } finally {
    release()
  }
  const done = await finished(first.id)
  assert.equal(done.source, 'manual')
  assert.equal(done.status, 'ready')
  assert.equal(requests.length, 1)
  await reopenWorkspace()
  assert.equal((await admin.call(path)).used, 1)
  await admin.call(detail(next.id), {}, 429)
  assert.equal(await read(next.id), null)
  assert.equal(requests.length, 1)
  t.mock.timers.tick(1000)
  assert.equal((await admin.call(path)).used, 0)
  await admin.call(detail(next.id), {})
  assert.equal((await finished(next.id)).status, 'ready')
  assert.equal(requests.length, 2)
  assert.equal((await admin.call(path)).used, 1)
})

test('上游失败或越权建议都不能放行任务，失败详情不泄露上游原文', async (t) => {
  const { admin, config, pending, finished, state, upstream } = await fixture(t)
  await admin.call(path, config())
  for (const status of [503, 200]) {
    upstream.status = status
    upstream.content = JSON.stringify({ ...findings, advice: 'approve', rationale: 'UPSTREAM_PRIVATE' })
    const { id } = await pending()
    const result = await finished(id)
    assert.equal(result.status, 'failed')
    assert.equal(result.findings, undefined)
    assert.doesNotMatch(JSON.stringify([result, await state()]), /UPSTREAM_PRIVATE/)
  }
  const after = await state()
  assert.ok(after.tasks.every((job) => job.status === 'waiting_approval' && job.attempts === 0))
  assert.equal(after.orders?.find((order) => order.id === 'SC20260518')?.status, '未发货')
})

test('进行中撤回，迟到的建议过期且不能复活已撤回的任务', async (t) => {
  const { admin, config, pending, read, state, finished, holdResponse, requests } = await fixture(t)
  await admin.call(path, config())
  const release = holdResponse()
  const task = await pending()
  try {
    const deadline = performance.now() + 5000
    while (!requests.length) {
      assert.ok(performance.now() < deadline, '模型未收到请求')
      await delay(10)
    }
    assert.equal((await read(task.id))?.status, 'running')
    await admin.call('/tasks/' + task.id + '/cancel', {})
  } finally {
    release()
  }
  const result = await finished(task.id)
  assert.equal(result.status, 'expired')
  assert.equal(result.findings, undefined)
  const job = (await state()).tasks.find((entry) => entry.id === task.id)!
  await admin.call(detail(task.id), {}, 409)
  assert.equal(job.status, 'cancelled')
  assert.equal(job.attempts, 0)
})

test('同一毫秒按提交顺序区分开关前后的任务，改换模型后旧建议过期且不会沿用原授权', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 5, 16) })
  const { admin, config, modelId, pending, read, finished, requests } = await fixture(t)
  const old = await pending()
  await admin.call(path, config())
  const live = await pending()
  assert.equal((await finished(live.id)).status, 'ready')
  assert.equal(await read(old.id), null)
  await admin.call('/models/' + modelId, { model: 'different' }, 200, 'PUT')
  assert.equal((await read(live.id))?.status, 'expired')
  assert.equal((await read(live.id))?.findings, undefined)
  await admin.call(detail(old.id), {}, 400)
  assert.equal(requests.length, 1)
})

test('模型请求排队期间关闭自动探索，未发出的探索不得调用模型，也不能造成任务批准', async (t) => {
  const { admin, config, holdResponse, requests, pending, read, finished, state } = await fixture(t)
  const release = holdResponse()
  await admin.call(path, config())
  const first = await pending()
  const second = await pending()
  try {
    const deadline = performance.now() + 5000
    while (!requests.length || !(await read(second.id))) {
      assert.ok(performance.now() < deadline)
      await delay(10)
    }
    await admin.call(path, { ...config(), revision: 1, enabled: false })
  } finally {
    release()
  }
  for (const job of [first, second]) assert.equal((await finished(job.id)).status, 'expired')
  assert.equal(requests.length, 1)
  assert.ok((await state()).tasks.every((t) => t.attempts === 0 && t.status === 'waiting_approval'))
})

test('回执使事前建议失效，事后复核不再推演原操作，也不向模型披露回执标识', async (t) => {
  const { admin, state, config, pending, finished, requests } = await fixture(t)
  await admin.call(path, config(2))
  const job = await pending()
  const before = await finished(job.id)
  assert.ok(before.checks.some((c) => c.kind === 'order'))
  const receipt = { receiptId: 'receipt-private-009', executedAt: Date.now() }
  const url = '/tasks/' + job.id + '/'
  await admin.call(url + 'receipt', receipt)
  const after = await finished(job.id)
  assert.equal(after.postAction, true)
  assert.equal(after.status, 'ready')
  assert.equal(
    after.checks.some((c) => c.kind === 'order'),
    false,
  )
  assert.ok(after.checks.some((c) => c.detail.includes('回执')))
  assert.equal(requests.length, 2)
  const sent = JSON.stringify(requests[1])
  assert.match(sent, /receipt_review/)
  assert.doesNotMatch(sent, /receipt-private-009|SC20260518|青芒/)
  await admin.call(url + 'approve', {}, 409)
  await admin.call(url + 'accept', { receiptId: receipt.receiptId, note: '已核实流水' })
  assert.equal((await state()).tasks[0].attempts, 0)
  assert.equal((await state()).orders![0].status, '未发货')
  assert.equal(requests.length, 2)
})
