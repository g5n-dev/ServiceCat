import assert from 'node:assert/strict'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import express from 'express'
import { localCopilot, copilotInstruction } from '../copilot.ts'
import { createAuth } from '../server/auth.ts'
import { createCopilot } from '../server/copilot.ts'
import { credential, environment } from './httpFixture.ts'

const input = { prompt: '把最少评测样本调整到 35 条', context: 'quality/release', lang: 'zh-CN' }
const proposal = {
  target: 'release',
  changes: [{ key: 'minSamples', value: '35' }],
  summary: '最少评测样本调整到 35 条',
}
const read = { action: 'read' }
const propose = { action: 'propose', proposal }

async function setup(t: TestContext) {
  const env = await environment(t)
  const health = await env.admin.download('/api/health')
  const origin = new URL(health.url).origin
  await health.json()
  const bridge = async (code: string, body: unknown, tenant = '') => {
    const res = await fetch(origin + (tenant ? '/t/' + tenant : '') + '/api/copilot/bridge', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + code },
      body: JSON.stringify(body),
    })
    assert.equal(res.headers.get('cache-control'), 'no-store')
    return { status: res.status, body: await res.json() }
  }
  return { ...env, bridge }
}

test('配对只提供明确输入，令牌只可成功交卷一次，提案不会直接写入配置', async (t) => {
  const { admin, account, store, bridge } = await setup(t)
  const operator = await account('operator')
  const before = structuredClone(store.state.release)
  const start = Date.now()
  const { code, id, expiresAt } = await operator.call('/copilot/pair', input)
  assert.match(code, /^[\w-]{43}$/)
  assert.ok(expiresAt >= start + 300000 && expiresAt <= Date.now() + 300000)
  await admin.call('/copilot/bridge', read, 401)
  await admin.call('/copilot/status', { id }, 404)
  await admin.call('/copilot/cancel', { id }, 404)
  assert.equal((await bridge(credential(), read)).status, 401)
  assert.deepEqual(await operator.call('/copilot/status', { id }), { status: 'waiting' })
  assert.deepEqual(await bridge(code, read), { status: 200, body: input })
  assert.deepEqual(await bridge(code, read), { status: 200, body: input })
  assert.equal((await bridge(code, { action: 'apply', proposal })).status, 400)
  assert.equal(
    (await bridge(code, { action: 'propose', proposal: { ...proposal, target: 'admin' } })).status,
    400,
  )
  assert.equal((await bridge(code, { ...propose, proposal: { ...proposal, summary: code } })).status, 400)
  assert.deepEqual(await operator.call('/copilot/status', { id }), { status: 'read' })
  const race = await Promise.all([bridge(code, propose), bridge(code, propose)])
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 401])
  assert.deepEqual(race.find((r) => r.status === 200)?.body, { ok: true })
  assert.equal((await bridge(code, read)).status, 401)
  const ready = await operator.call('/copilot/status', { id })
  assert.equal(ready.status, 'ready')
  assert.deepEqual(ready.proposal, proposal)
  assert.deepEqual(ready.usage.estimated, ['input', 'output', 'total'])
  assert.ok(ready.usage.input > 0 && ready.usage.output > 0)
  assert.equal(ready.usage.total, ready.usage.input + ready.usage.output)
  assert.deepEqual(store.state.release, before)
  const snapshot = JSON.stringify(await admin.call('/state'))
  for (const key of [code, input.prompt, id, proposal.summary]) assert.ok(!snapshot.includes(key))
  await operator.call('/copilot/cancel', { id })
  await operator.call('/copilot/status', { id }, 404)
})

test('客户和坐席无权配对或调用模型，拒绝注入配置、凭据和越长输入', async (t) => {
  const { admin, account, guest } = await setup(t)
  for (const who of [guest, await account('customer'), await account('agent')]) {
    for (const action of ['pair', 'status', 'cancel', 'suggest'])
      await who.call('/copilot/' + action, input, 403)
  }
  for (const packet of [
    { ...input, prompt: '' },
    { ...input, prompt: 'x'.repeat(1201) },
    { ...input, lang: 'fr' },
    { ...input, context: { page: 'quality' } },
    { ...input, history: 'current state' },
    { ...input, prompt: 'API_KEY=' + credential() },
    { ...input, prompt: '配置 sk-sp-' + credential() },
    { ...input, prompt: '测试 sk-sp-AB.CDE.FGH1234567890' },
    { ...input, context: 'sk-sp-AB.CDE.FGH1234567890' },
    { ...input, context: 'Bearer ' + credential() },
    { ...input, prompt: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=' + credential() },
  ]) {
    const error = await admin.call('/copilot/pair', packet, 400)
    if (packet.prompt) assert.ok(!JSON.stringify(error).includes(packet.prompt))
  }
})

test('新配对、取消、注销、账号禁用、过期和重启均使旧码不可读取', async (t) => {
  const { admin, account, bridge, reopenWorkspace } = await setup(t)
  const pair = () => admin.call('/copilot/pair', input)
  const old = await pair()
  const next = await pair()
  assert.notEqual(old.code, next.code)
  assert.equal((await bridge(old.code, read)).status, 401)
  await admin.call('/copilot/cancel', { id: old.id }, 404)
  assert.equal((await bridge(next.code, read)).status, 200)
  await admin.call('/copilot/cancel', { id: next.id })
  assert.equal((await bridge(next.code, read)).status, 401)
  const operator = await account('operator')
  const logout = await operator.call('/copilot/pair', input)
  await operator.call('/auth/logout', {})
  assert.equal((await bridge(logout.code, read)).status, 401)
  const second = await account('operator', 'other')
  const off = await second.call('/copilot/pair', input)
  const { id } = (await second.call('/auth/me')).user
  await admin.call('/auth/users/' + id, { enabled: false }, 200, 'PUT')
  assert.equal((await bridge(off.code, propose)).status, 401)
  const expired = await pair()
  const clock = t.mock.method(Date, 'now', () => expired.expiresAt)
  assert.equal((await bridge(expired.code, propose)).status, 401)
  clock.mock.restore()
  const latest = await pair()
  await reopenWorkspace()
  assert.equal((await bridge(latest.code, read)).status, 401)
  await admin.call('/copilot/status', { id: latest.id }, 404)
})

test('租户的配对不得跨工作区，租户停用后不能恢复旧令牌', async (t) => {
  const { admin, browser, bridge } = await setup(t)
  const slug = 'isolated',
    password = credential()
  await admin.call('/tenants', { slug, name: '隔离', password }, 201)
  const tenant = browser(false, slug)
  await tenant.call('/auth/login', { name: 'admin', password })
  const { id, code } = await tenant.call('/copilot/pair', input)
  const main = await admin.call('/copilot/pair', input)
  assert.equal((await bridge(main.code, read, slug)).status, 401)
  assert.equal((await bridge(code, read)).status, 401)
  assert.equal((await bridge(code, read, slug)).status, 200)
  await admin.call('/copilot/status', { id }, 404)
  for (const enabled of [false, true]) await admin.call('/tenants/' + slug, { enabled }, 200, 'PATCH')
  assert.equal((await bridge(code, read, slug)).status, 401)
  assert.equal((await bridge(main.code, read)).status, 200)
})

test('配对池满时可替换本人配对，回收刚过期的名额但不驱逐其他人的有效配对', async (t) => {
  const { dir, store } = await environment(t)
  // Exercise the real pool and router without hashing 65 passwords. Only
  // identity and the clock are fixtures. The other tests use real logins.
  const auth = createAuth(dir)
  const copilot = createCopilot(store, { ...auth, sessionGuard: () => () => true }, async () =>
    assert.fail('配对不应调用模型'),
  )
  const app = express().use(express.json())
  app.use(
    '/:owner',
    (req, res, next) => {
      res.locals.user = { id: req.params.owner }
      next()
    },
    copilot.router,
  )
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const { port } = address
    async function post(owner: number, path = 'pair', body: unknown = input, status = 200) {
      const res = await fetch(`http://127.0.0.1:${port}/${owner}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert.equal(res.status, status)
      return res.json()
    }
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const oldest = await post(0)
    now += 60_000
    const others = await Promise.all(Array.from({ length: 63 }, (_, i) => post(i + 1)))
    now = oldest.expiresAt - 1
    await post(64, 'pair', input, 429)
    const renewed = await post(1)
    await post(1, 'status', { id: others[0].id }, 404)
    await post(64, 'pair', input, 429)
    now++
    await post(64)
    await post(0, 'status', { id: oldest.id }, 404)
    await post(0, 'pair', input, 429)
    assert.deepEqual(await post(1, 'status', { id: renewed.id }), { status: 'waiting' })
    assert.deepEqual(await post(2, 'status', { id: others[1].id }), { status: 'waiting' })
    await post(1, 'cancel', { id: renewed.id })
    await post(0)
  } finally {
    server.closeAllConnections()
    server.close()
    copilot.close()
    auth.close()
  }
})

test('同账号另一个浏览器退出不打断当前配对，降权后旧建议和新授权都失效', async (t) => {
  const { admin, browser, bridge } = await setup(t)
  const login = { name: '双端运营', password: credential() }
  await admin.call('/auth/users', { ...login, role: 'operator' }, 201)
  const first = browser(),
    second = browser()
  const { user } = await first.call('/auth/login', login)
  await second.call('/auth/login', login)
  const previous = await first.call('/copilot/pair', input)
  const current = await second.call('/copilot/pair', input)
  await first.call('/auth/logout', {})
  assert.equal((await bridge(previous.code, read)).status, 401)
  assert.equal((await bridge(current.code, propose)).status, 200)
  const ready = await second.call('/copilot/status', { id: current.id })
  assert.equal(ready.status, 'ready')
  assert.deepEqual(ready.proposal, proposal)
  assert.deepEqual(ready.usage.estimated, ['input', 'output', 'total'])
  assert.ok(ready.usage.input > 0 && ready.usage.output > 0)
  assert.equal(ready.usage.total, ready.usage.input + ready.usage.output)
  await admin.call('/auth/users/' + user.id, { role: 'agent' }, 200, 'PUT')
  await second.call('/copilot/status', { id: current.id }, 401)
  await second.call('/auth/login', login)
  await second.call('/copilot/pair', input, 403)
  await admin.call('/auth/users/' + user.id, { role: 'operator' }, 200, 'PUT')
  await second.call('/auth/login', login)
  await second.call('/copilot/status', { id: current.id }, 404)
  const renewed = await second.call('/copilot/pair', input)
  await admin.call('/auth/users/' + user.id, { role: 'agent' }, 200, 'PUT')
  assert.equal((await bridge(renewed.code, propose)).status, 401)
})

test('桥接拒绝越界、串字段和夹带凭据的建议，允许纠正后以同一码提交一次', async (t) => {
  const { admin, bridge, store } = await setup(t)
  const before = structuredClone(store.state.policy)
  const { id, code } = await admin.call('/copilot/pair', input)
  assert.equal((await bridge(code, read)).status, 200)
  const secret = credential()
  for (const invalid of [
    { changes: [...proposal.changes, ...proposal.changes] },
    { changes: [...proposal.changes, { key: 'minConfidence', value: '0.4' }] },
    { changes: [{ key: 'minSamples', value: '0' }] },
    { target: 'guide' },
    { changes: [] },
    { summary: '访问 https://example.invalid/' + secret },
    { summary: '密码：' + secret },
    { summary: '建议\u202e提交' },
  ]) {
    const rejected = await bridge(code, { action: 'propose', proposal: { ...proposal, ...invalid } })
    assert.equal(rejected.status, 400)
    assert.ok(!JSON.stringify(rejected.body).includes(secret))
  }
  assert.deepEqual(await admin.call('/copilot/status', { id }), { status: 'read' })
  const guide = { target: 'guide', summary: '请补充希望设置的最少样本数。', changes: [] }
  assert.equal((await bridge(code, { action: 'propose', proposal: guide })).status, 200)
  assert.equal((await bridge(code, propose)).status, 401)
  const ready = await admin.call('/copilot/status', { id })
  assert.equal(ready.status, 'ready')
  assert.deepEqual(ready.proposal, guide)
  assert.deepEqual(ready.usage.estimated, ['input', 'output', 'total'])
  assert.ok(ready.usage.input > 0 && ready.usage.output > 0)
  assert.equal(ready.usage.total, ready.usage.input + ready.usage.output)
  assert.deepEqual(store.state.policy, before)
})

async function modelFixture(t: TestContext, provider: 'ollama' | 'openai') {
  const env = await environment(t)
  const operator = await env.account('operator')
  const key = credential()
  const captures: { messages: { role: string; content: string }[]; format?: unknown; model: string }[] = []
  const answers: string[] = []
  const service = express().use(express.json())
  service.post(provider === 'ollama' ? '/api/chat' : '/v1/chat/completions', (req, res) => {
    if (provider === 'openai' && req.get('authorization') !== 'Bearer ' + key) return res.sendStatus(401)
    captures.push(req.body)
    const content = answers.shift()
    if (!content) return res.status(500).json({ error: key })
    const message = { role: 'assistant', content }
    if (provider === 'ollama') return res.json({ message, prompt_eval_count: 17, eval_count: 9, done: true })
    res.json({
      choices: [{ message, finish_reason: 'stop' }],
      usage: { prompt_tokens: 17, completion_tokens: 9 },
    })
  })
  const server = service.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const baseUrl = 'http://127.0.0.1:' + address.port + (provider === 'ollama' ? '' : '/v1')
  const config = await env.admin.call(
    '/models',
    {
      name: '建议助手',
      provider,
      model: 'test-suggest',
      baseUrl,
      ...(provider === 'openai' ? { apiKey: key } : {}),
      active: true,
      stream: false,
    },
    201,
  )
  return { ...env, operator, modelId: config.id, captures, answers, key }
}

for (const provider of ['ollama', 'openai'] as const) {
  test(provider + ' 建议通过已确认的对话模型，最小化发送、强类型校验并计入模型预算', async (t) => {
    const { store, operator, modelId, captures, answers, key } = await modelFixture(t, provider)
    const data = { ...input, prompt: 'Set sample rate to 42%', lang: 'en' }
    const packet = { ...data, modelId }
    const quality = {
      target: 'quality',
      summary: 'Sample 42% of turns.',
      changes: [{ key: 'sampleRate', value: '42' }],
    }
    const before = structuredClone(store.state.qualityAutomation)
    await operator.call('/copilot/suggest', { ...packet, modelId: 'stale' }, 400)
    await operator.call('/copilot/suggest', { ...packet, prompt: 'Authorization: Bearer ' + key }, 400)
    await operator.call('/copilot/suggest', { ...packet, config: store.state.settings }, 400)
    await operator.call('/copilot/suggest', { ...packet, prompt: '测试 sk-sp-AB.CDE.FGH1234567890' }, 400)
    assert.equal(captures.length, 0)
    answers.push(JSON.stringify(quality))
    assert.deepEqual(await operator.call('/copilot/suggest', packet), {
      model: '建议助手',
      proposal: quality,
      usage: { input: 17, output: 9, total: 26 },
    })
    assert.equal(captures.length, 1)
    assert.equal(captures[0].model, 'test-suggest')
    const task = provider === 'ollama' ? localCopilot(data.prompt) : undefined
    assert.equal(captures[0].messages.length, 2)
    assert.deepEqual(captures[0].messages[0], {
      role: 'system',
      content: task?.instruction ?? copilotInstruction,
    })
    assert.equal(captures[0].messages[1].role, 'user')
    assert.deepEqual(JSON.parse(captures[0].messages[1].content), data)
    assert.deepEqual(captures[0].format, task?.format)
    assert.equal(JSON.stringify(captures).includes(key), false)
    assert.deepEqual(store.state.qualityAutomation, before)
    const event = store.state.events.find((e) => e.type === 'model.completed' && e.data.scene === 'copilot')
    assert.ok(event)
    assert.equal(event.data.modelId, modelId)
    assert.equal(event.data.provider, provider)
    assert.equal(event.data.inputTokens, 17)
    assert.equal(event.data.outputTokens, 9)
    assert.equal(event.data.totalTokens, 26)
    assert.ok(!JSON.stringify(event).includes(data.prompt))
    assert.equal(store.state.modelUsage?.find((m) => m.id === modelId)?.count, 1)
    answers.push(
      JSON.stringify({ ...quality, changes: [{ key: 'sampleRate', value: '120' }] }),
      JSON.stringify({ ...quality, changes: [{ key: 'webhook', value: 'x' }] }),
      JSON.stringify({ ...quality, summary: 'password=' + key }),
      'invalid response ' + key,
    )
    for (let i = 0; i < 5; i++) {
      const failure = await operator.call('/copilot/suggest', packet, 400)
      assert.ok(!JSON.stringify(failure).includes(key))
    }
    assert.equal(captures.length, 6)
    assert.equal(store.state.modelUsage?.find((m) => m.id === modelId)?.count, 5)
    Object.assign(store.state.settings, { budget: 1, inputPrice: 1000000 })
    await operator.call('/copilot/suggest', packet, 400)
    assert.equal(captures.length, 6)
    assert.deepEqual(store.state.qualityAutomation, before)
  })
}

test('Ollama 的字段和数值约束来自当前需求，阻止虚构配置或扩大范围', () => {
  const gate = localCopilot('将上线门禁最低样本设成 67')
  const gateProposal = {
    target: 'release' as const,
    changes: [{ key: 'minSamples', value: '67' }],
    summary: '调整样本门槛',
  }
  assert.ok(gate.accepts(gateProposal))
  assert.equal(gate.accepts({ ...gateProposal, changes: [{ key: 'minSamples', value: '30' }] }), false)
  assert.equal(gate.accepts({ ...gateProposal, changes: [{ key: 'minImproved', value: '67' }] }), false)
  assert.equal(gate.accepts({ ...gateProposal, target: 'delivery' }), false)
  assert.ok(
    localCopilot('质检抽样率改为 19.5%').accepts({
      target: 'quality',
      changes: [{ key: 'sampleRate', value: '19.5' }],
      summary: '抽检比例',
    }),
  )
  assert.ok(
    localCopilot('任务首次分发时发送企业微信通知').accepts({
      target: 'delivery',
      changes: [
        { key: 'provider', value: 'wecom' },
        { key: 'assigned', value: 'true' },
      ],
      summary: '分发通知',
    }),
  )
  for (const prompt of [
    '门禁最少样本改为 0',
    '质检抽样率改为 -5%',
    '质检抽样率改为 101%',
    '如何启用门禁？',
    '同时设门禁样本数 10 和质检抽样率 20%',
    '开启门禁并关闭独立审批',
  ]) {
    const task = localCopilot(prompt)
    assert.ok(task.accepts({ target: 'guide', changes: [], summary: '需明确配置' }), prompt)
    assert.ok(!task.accepts(gateProposal))
  }
})

test('本地快捷提议覆盖必要字段，保留分钟、百分比和置信度的不同单位', () => {
  const quality = localCopilot('每 20 分钟质检一次，抽检 30%')
  const sample = (intervalMinutes: string, sampleRate: string) => ({
    target: 'quality' as const,
    changes: [
      { key: 'sampleRate', value: sampleRate },
      { key: 'intervalMinutes', value: intervalMinutes },
    ],
    summary: '调整自动质检',
  })
  assert.ok(quality.accepts(sample('20', '30')))
  assert.ok(!quality.accepts(sample('30', '20')))
  assert.ok(localCopilot('抽检 17.5%，每 95 分钟执行').accepts(sample('95', '17.5')))
  const delivery = localCopilot('用企业微信分发评测，60 分钟后提醒')
  const draft = {
    target: 'delivery' as const,
    summary: '启动分发和提醒',
    changes: [
      { key: 'provider', value: 'wecom' },
      { key: 'assigned', value: 'true' },
      { key: 'reminderMinutes', value: '60' },
      { key: 'reminder', value: 'true' },
    ],
  }
  assert.ok(delivery.accepts(draft))
  assert.ok(!delivery.accepts({ ...draft, changes: draft.changes.slice(0, 3) }))
  assert.ok(
    localCopilot('门禁至少评测 50 条，需要其他管理员审批').accepts({
      target: 'release',
      summary: '开启审核',
      changes: [
        { key: 'minSamples', value: '50' },
        { key: 'requireApproval', value: 'true' },
      ],
    }),
  )
  assert.ok(
    localCopilot('将策略最低置信度调到 0.85').accepts({
      target: 'policy',
      summary: '调整置信度',
      changes: [{ key: 'minConfidence', value: '0.85' }],
    }),
  )
})

test('enabled=false 的字段名不会被解读为启用，布尔值方向必须一致', () => {
  const task = localCopilot('enabled=false')
  const check = (value: string) =>
    task.accepts({ target: 'release', changes: [{ key: 'enabled', value }], summary: '上线门禁' })
  assert.ok(check('false'))
  assert.ok(!check('true'))
})

test('显式 approval 只接受指定审批范围，普通独立审批语句仍指向门禁', () => {
  for (const value of ['all', 'write']) {
    const task = localCopilot('approval = ' + value)
    const check = (choice: string) =>
      task.accepts({ target: 'policy', changes: [{ key: 'approval', value: choice }], summary: '审批范围' })
    assert.ok(check(value))
    assert.ok(!check(value === 'all' ? 'write' : 'all'))
  }
  assert.ok(
    localCopilot('enable independent approval').accepts({
      target: 'release',
      changes: [{ key: 'requireApproval', value: 'true' }],
      summary: '启用独立审批',
    }),
  )
})

test('同一需求中的显式数值逐字段绑定，冲突、非法或跨编辑器的赋值仅给指引', () => {
  const check = (sampleRate: string, intervalMinutes: string) => ({
    target: 'quality' as const,
    changes: [
      { key: 'sampleRate', value: sampleRate },
      { key: 'intervalMinutes', value: intervalMinutes },
    ],
    summary: '设置抽样比例和执行间隔',
  })
  const task = localCopilot('sampleRate＝42，intervalMinutes: 30')
  assert.ok(task.accepts(check('42', '30')))
  assert.ok(!task.accepts(check('30', '42')))
  for (const prompt of [
    'approval=all; approval=write',
    'approval=off',
    'enabled=maybe',
    'minSamples=0',
    'sampleRate=45, minSamples=20',
  ]) {
    const guide = localCopilot(prompt)
    assert.ok(guide.accepts({ target: 'guide', changes: [], summary: '请核对输入' }), prompt)
  }
})

test('配对建议的用量与交卷同时提交，写入失败可重试，读取与重复交卷不重复计数', async (t) => {
  const { admin, store, dir, bridge } = await setup(t)
  const { id, code } = await admin.call('/copilot/pair', input)
  await bridge(code, read)
  assert.deepEqual((await admin.call('/usage/tokens')).rows, [])
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  try {
    db.exec(
      "CREATE TRIGGER reject_pair BEFORE INSERT ON token_usage BEGIN SELECT RAISE(ABORT,'injected'); END",
    )
    assert.equal((await bridge(code, propose)).status, 400)
    assert.deepEqual(await admin.call('/copilot/status', { id }), { status: 'read' })
    assert.deepEqual((await admin.call('/usage/tokens')).rows, [])
    assert.equal(
      store.state.events.some((e) => e.data.personalPlan),
      false,
    )
    db.exec('DROP TRIGGER reject_pair')
  } finally {
    db.close()
  }
  assert.equal((await bridge(code, propose)).status, 200)
  const result = await admin.call('/copilot/status', { id })
  assert.deepEqual(await admin.call('/copilot/status', { id }), result)
  assert.equal((await bridge(code, propose)).status, 401)
  const report = await admin.call('/usage/tokens')
  assert.equal(report.rows.length, 1)
  const r = report.rows[0]
  assert.deepEqual([r.scene, r.count, r.local, r.total], ['copilot', 1, 1, result.usage.total])
  assert.equal(store.state.events.filter((e) => e.data.personalPlan).length, 1)
  assert.equal(store.state.modelUsage?.length, 0)
  assert.ok(!JSON.stringify(report).includes(input.prompt))
})
