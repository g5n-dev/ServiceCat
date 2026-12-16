import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import express, { type Response } from 'express'
import { credential, environment } from './httpFixture.ts'
import type { TokensReport } from '../usage.ts'

const endpoint = '/training/sample'

function reply(res: Response, index: number) {
  res.json({
    choices: [{ message: { role: 'assistant', content: '候选答复' + index }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 3 },
  })
}

async function fixture(t: TestContext, respond: (res: Response, index: number, key: string) => void = reply) {
  const env = await environment(t)
  const apiKey = credential()
  const calls: Record<string, unknown>[] = []
  const server = express()
    .use(express.json())
    .post('/v1/chat/completions', (req, res) => {
      if (req.get('authorization') !== 'Bearer ' + apiKey) return res.sendStatus(401)
      calls.push(req.body)
      respond(res, calls.length, apiKey)
    })
    .listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const config = {
    provider: 'openai',
    kind: 'chat',
    model: 'training-model',
    name: '本机训练采样',
    baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
    apiKey,
    active: true,
    stream: false,
  }
  const { id: modelId } = await env.admin.call('/models', config, 201)
  const packet = { modelId, prompt: '帮我取消昨天的订单并退款', count: 3 }
  const events = () => env.store.state.events.filter((e) => e.data.scene === 'training')
  return { env, admin: env.admin, packet, calls, config, events }
}

async function stalled(t: TestContext) {
  let ready!: (res: Response) => void
  const first = new Promise<Response>((resolve) => {
    ready = resolve
  })
  const context = await fixture(t, (res, index) => {
    if (index === 1) return ready(res)
    reply(res, index)
  })
  return { ...context, first }
}

test('训练采样单独计量每次生成，不发工具或历史，不创建业务会话和任务', async (t) => {
  const { env, admin, packet, calls, config, events } = await fixture(t)
  const operator = await env.account('operator')
  const sample = await operator.call(endpoint, packet)
  assert.deepEqual(sample.responses, ['候选答复1', '候选答复2', '候选答复3'])
  assert.match(sample.policy, /^openai\/training-model@[a-f0-9]{12}$/)
  assert.match(sample.rolloutId, /^[a-f0-9-]{36}$/)
  assert.equal(calls.length, 3)
  for (const call of calls) {
    assert.deepEqual(call.messages, [{ role: 'user', content: packet.prompt }])
    assert.equal(call.max_tokens, 512)
    assert.equal(call.model, config.model)
    assert.equal(call.tools, undefined)
  }
  assert.equal(env.store.state.sessions.length, 0)
  assert.equal(env.store.state.tasks.length, 0)
  assert.deepEqual(
    events().map(({ type, data }) => [type, data.rolloutId, data.index]),
    [
      ['model.completed', sample.rolloutId, 0],
      ['model.completed', sample.rolloutId, 1],
      ['model.completed', sample.rolloutId, 2],
    ],
  )
  for (const value of [config.apiKey, config.baseUrl, packet.prompt, '候选答复'])
    assert.ok(!JSON.stringify(events()).includes(value))
  const report: TokensReport = await admin.call('/usage/tokens')
  assert.deepEqual(
    report.rows.map((r) => [r.id, r.scene, r.count, r.input, r.output, r.total]),
    [[packet.modelId, 'training', 3, 300, 9, 309]],
  )
  await env.reopenWorkspace()
  assert.deepEqual(await admin.call('/usage/tokens'), report)
  const next = await admin.call(endpoint, { ...packet, count: 1 })
  assert.notEqual(next.rolloutId, sample.rolloutId)
  assert.equal(next.policy, sample.policy)
  await admin.call('/models/' + packet.modelId, { temperature: 0.8 }, 200, 'PUT')
  const changed = await admin.call(endpoint, { ...packet, count: 1 })
  assert.notEqual(changed.policy, sample.policy)
})

test('仅管理和运营可请求工作区内已启用的对话模型，采样参数严格校验', async (t) => {
  const { env, admin, packet, calls, config } = await fixture(t)
  await env.browser().call(endpoint, packet, 401)
  await env.guest.call(endpoint, packet, 403)
  await (await env.account('agent')).call(endpoint, packet, 403)
  for (const count of [0, 9, 1.1, '3', undefined]) await admin.call(endpoint, { ...packet, count }, 400)
  for (const prompt of ['  ', 'x'.repeat(12001)]) await admin.call(endpoint, { ...packet, prompt }, 400)
  await admin.call(endpoint, { ...packet, tools: [] }, 400)
  await admin.call(endpoint, { ...packet, modelId: 'outside-workspace' }, 409)
  const asr = await admin.call('/models', { ...config, kind: 'asr' }, 201)
  await admin.call(endpoint, { ...packet, modelId: asr.id }, 409)
  await admin.call('/models/' + packet.modelId + '/deactivate', {})
  await admin.call(endpoint, packet, 409)
  assert.equal(calls.length, 0)
})

test('模型采样经人工评分、保存和重启后，PPO 与 GRPO 导出保留策略与批次', async (t) => {
  const { admin, env, packet, calls } = await fixture(t)
  const operator = await env.account('operator')
  const { prompt } = packet
  const ppo = await operator.call(endpoint, { ...packet, count: 1 })
  const grpo = await operator.call(endpoint, { ...packet, count: 2 })
  const save = async (label: unknown) => {
    const { id, revision } = await operator.call('/training', {
      input: { prompt, label, note: '' },
      previous: null,
    })
    return { id, revision }
  }
  const record = await save({
    kind: 'ppo',
    policy: ppo.policy,
    rolloutId: ppo.rolloutId,
    response: ppo.responses[0],
    reward: 0.75,
  })
  const group = await save({
    kind: 'grpo',
    policy: grpo.policy,
    rolloutId: grpo.rolloutId,
    responses: grpo.responses.map((response: string, i: number) => ({ response, reward: i * 2 - 1 })),
  })
  await env.reopenWorkspace()
  const exported = async (format: string, ref: typeof record) => {
    const { jsonl } = await admin.call('/training/export', { format, records: [ref] })
    return JSON.parse(jsonl)
  }
  assert.deepEqual(await exported('ppo', record), {
    prompt,
    response: ppo.responses[0],
    reward: 0.75,
    policy: ppo.policy,
    rollout_id: ppo.rolloutId,
  })
  assert.deepEqual(await exported('grpo', group), {
    prompt,
    responses: grpo.responses,
    rewards: [-1, 1],
    relative_rewards: [-1, 1],
    policy: grpo.policy,
    rollout_id: grpo.rolloutId,
  })
  assert.equal(calls.length, 3)
})

test('租户间模型、并发和用量隔离，另一租户不能借用模型 ID', { timeout: 15000 }, async (t) => {
  const { admin, env, packet, first, config } = await stalled(t)
  const password = credential()
  await admin.call('/tenants', { slug: 'garden', name: '花园', password }, 201)
  const tenant = env.browser(false, 'garden')
  await tenant.call('/auth/login', { name: 'admin', password })
  await tenant.call(endpoint, packet, 409)
  const { id: modelId } = await tenant.call('/models', config, 201)
  const pending = admin.call(endpoint, { ...packet, count: 1 })
  const response = await first
  const other = await tenant.call(endpoint, { ...packet, modelId, count: 2 })
  reply(response, 1)
  const result = await pending
  assert.deepEqual(result.responses, ['候选答复1'])
  assert.deepEqual(other.responses, ['候选答复2', '候选答复3'])
  assert.equal((await tenant.call('/usage/tokens')).rows[0].count, 2)
  assert.equal((await admin.call('/usage/tokens')).rows[0].count, 1)
})

test('训练采样中途上游失败时关闭整组，已完成调用仍计量且不暴露密钥或部分结果', async (t) => {
  const { admin, packet, calls, events, config } = await fixture(t, (res, index, key) => {
    if (index === 2) return res.status(503).json({ error: key })
    reply(res, index)
  })
  const failure = await admin.call(endpoint, packet, 502)
  assert.deepEqual(Object.keys(failure), ['error'])
  assert.equal(calls.length, 2)
  assert.deepEqual(
    events().map((e) => e.type),
    ['model.completed', 'model.failed'],
  )
  assert.ok(!JSON.stringify([events(), failure]).includes(config.apiKey))
  assert.equal((await admin.call('/usage/tokens')).rows[0].count, 1)
  const next = await admin.call(endpoint, { ...packet, count: 1 })
  assert.deepEqual(next.responses, ['候选答复3'])
})

test('每次训练采样前检查工作空间预算，耗尽时不发下一次调用', async (t) => {
  const { admin, packet, calls } = await fixture(t)
  await admin.call('/settings', { inputPrice: 10000, outputPrice: 0, budget: 1 })
  const { error } = await admin.call(endpoint, { ...packet, count: 8 }, 409)
  assert.match(error, /预算/)
  assert.equal(calls.length, 1)
  assert.equal((await admin.call('/usage/tokens')).rows[0].count, 1)
})

test('未回传用量时本地估算；候选同答不虚构变化、不额外重试', async (t) => {
  const { admin, packet, calls } = await fixture(t, (res) => {
    res.json({ choices: [{ message: { content: '重复答复' }, finish_reason: 'stop' }] })
  })
  const { responses } = await admin.call(endpoint, { ...packet, count: 8 })
  assert.deepEqual(responses, Array(8).fill('重复答复'))
  assert.equal(calls.length, 8)
  const report: TokensReport = await admin.call('/usage/tokens')
  const [row] = report.rows
  assert.equal(row.scene, 'training')
  assert.equal(row.local, 8)
  assert.ok(row.input > 0 && row.output > 0)
  assert.equal(row.total, row.input + row.output)
})

test('同一工作空间一次只允许一组采样，配置变更时不混合不同模型的输出', { timeout: 15000 }, async (t) => {
  const { admin, packet, calls, config, events, first } = await stalled(t)
  const pending = admin.call(endpoint, packet, 409)
  const response = await first
  await admin.call(endpoint, packet, 429)
  await admin.call('/models/' + packet.modelId, { model: 'changed' }, 200, 'PUT')
  reply(response, 1)
  assert.match((await pending).error, /模型配置/)
  assert.equal(calls.length, 1)
  assert.equal(events()[0].data.model, config.model)
  assert.equal((await admin.call(endpoint, packet)).responses.length, 3)
  assert.equal(calls[1].model, 'changed')
})

test('运营账号被停用时立即终止训练采样，不再请求后续候选', { timeout: 15000 }, async (t) => {
  const { admin, env, packet, calls, first } = await stalled(t)
  const operator = await env.account('operator')
  const { user } = await operator.call('/auth/me')
  const pending = operator.call(endpoint, packet, 403)
  const response = await first
  const cancelled = once(response, 'close')
  await admin.call('/auth/users/' + user.id, { enabled: false }, 200, 'PUT')
  await Promise.all([pending, cancelled])
  assert.equal(calls.length, 1)
  assert.deepEqual((await admin.call('/usage/tokens')).rows, [])
})

test('客户端断开后取消上游请求，并释放采样占用', { timeout: 15000 }, async (t) => {
  const { admin, packet, calls, first } = await stalled(t)
  const controller = new AbortController()
  const original = globalThis.fetch
  const client = t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) =>
    original(url, url.endsWith(endpoint) ? { ...init, signal: controller.signal } : init),
  )
  const pending = assert.rejects(admin.call(endpoint, packet), { name: 'AbortError' })
  const cancelled = once(await first, 'close')
  controller.abort()
  await Promise.all([pending, cancelled])
  client.mock.restore()
  assert.equal(calls.length, 1)
  assert.deepEqual((await admin.call(endpoint, { ...packet, count: 1 })).responses, ['候选答复2'])
})

test('工作区关闭时终止在途采样，重启后不记录未完成用量', { timeout: 15000 }, async (t) => {
  const { admin, env, packet, calls, first } = await stalled(t)
  const pending = admin.call(endpoint, packet, 403)
  const cancelled = once(await first, 'close')
  await env.reopenWorkspace()
  await Promise.all([pending, cancelled])
  assert.equal(calls.length, 1)
  assert.deepEqual((await admin.call('/usage/tokens')).rows, [])
})

test('同组采样共用两分钟截止时间，超时终止上游且释放配额', { timeout: 15000 }, async (t) => {
  const { admin, packet, calls, first } = await stalled(t)
  const deadline = new AbortController()
  const original = AbortSignal.timeout
  const timer = t.mock.method(AbortSignal, 'timeout', (ms: number) =>
    ms === 120000 ? deadline.signal : original(ms),
  )
  const pending = admin.call(endpoint, packet, 504)
  const cancelled = once(await first, 'close')
  deadline.abort()
  const [failure] = await Promise.all([pending, cancelled])
  timer.mock.restore()
  assert.match(failure.error, /超时/)
  assert.equal(calls.length, 1)
  assert.deepEqual((await admin.call(endpoint, { ...packet, count: 1 })).responses, ['候选答复2'])
})

test(
  '真实本机 Ollama · 单次和成组采样、人工奖励和 JSONL 保持逐项对应',
  {
    skip: process.env.SERVICECAT_TEST_OLLAMA !== '1',
  },
  async (t) => {
    const { admin } = await environment(t)
    const baseUrl = 'http://127.0.0.1:11434'
    const { models } = await (await fetch(baseUrl + '/api/tags')).json()
    const local =
      models.find((m: { name: string }) => m.name === 'qwen2.5:0.5b') ??
      models.find((m: { name: string; size: number }) => m.size > 0 && !/cloud|embed/i.test(m.name))
    assert.ok(local, '请准备本机对话模型')
    const { id: modelId } = await admin.call(
      '/models',
      {
        baseUrl,
        model: local.name,
        provider: 'ollama',
        kind: 'chat',
        name: '本机测试',
        active: true,
        stream: false,
      },
      201,
    )
    const prompt = '用一句话告诉客户，可以在订单详情页查物流。'
    for (const count of [1, 2]) {
      const { responses, policy, rolloutId } = await admin.call(endpoint, { modelId, prompt, count })
      assert.equal(responses.length, count)
      for (const text of responses) assert.ok(text.trim())
      const label =
        count === 1
          ? { kind: 'ppo', response: responses[0], reward: 0, policy, rolloutId }
          : {
              kind: 'grpo',
              responses: responses.map((response: string, i: number) => ({ response, reward: i })),
              policy,
              rolloutId,
            }
      const { id, revision } = await admin.call('/training', {
        input: { label, prompt, note: '测试使用固定奖励，不评价实际生成质量' },
        previous: null,
      })
      const { jsonl } = await admin.call('/training/export', {
        format: label.kind,
        records: [{ id, revision }],
      })
      const sample = JSON.parse(jsonl)
      assert.deepEqual(sample.responses ?? [sample.response], responses)
      if (count === 2) assert.deepEqual(sample.relative_rewards, [-1, 1])
      else assert.equal(sample.reward, 0)
      t.diagnostic(local.name + ' ' + label.kind + ' ' + responses.length + ' samples')
    }
  },
)
