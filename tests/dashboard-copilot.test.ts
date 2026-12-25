import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import express from 'express'
import {
  copilotSchema,
  dashboardAllowed,
  dashboardSuggestion,
  localCopilot,
  type CopilotProposal,
} from '../copilot.ts'
import { metricIds } from '../dashboard.ts'
import { environment } from './httpFixture.ts'

const input = {
  prompt: '大盘只看近24小时活跃会话、未承接意图和人工接待占比',
  lang: 'zh-CN',
  context: 'dashboard',
}
const card = (key: string, value = 'true') => ({ key, value })
const only = card('mode', 'only')
const day = card('range', 'day')
const proposal = (...changes: CopilotProposal['changes']): CopilotProposal => ({
  target: 'dashboard',
  changes,
  summary: '请核对大盘布局',
})
const expected = proposal(only, day, card('active'), card('missed'), card('handoff'))

test('中英文只看保留提及顺序，混合显隐绑定各自指标，支持独立修改范围', () => {
  for (const prompt of [
    input.prompt,
    'Please show only active sessions, missed intents and human handoff rate on the dashboard for the last 24 hours',
    'mode=only, range=day, active=true, missed=true, handoff=true',
  ]) {
    assert.deepEqual(dashboardSuggestion(prompt), expected.changes)
    const task = localCopilot(prompt)
    assert.ok(task.accepts(expected))
    assert.ok(!task.accepts(proposal(only, day, card('missed'), card('active'), card('handoff'))))
    assert.ok(!task.accepts(proposal(only, day, card('active'), card('tokens'), card('handoff'))))
  }
  assert.deepEqual(
    dashboardSuggestion('大盘隐藏意图覆盖率、意图完成率和执行任务，添加待审批任务与执行失败'),
    [
      card('coverage', 'false'),
      card('completion', 'false'),
      card('tasks', 'false'),
      card('waiting'),
      card('failures'),
    ],
  )
  assert.deepEqual(dashboardSuggestion('大盘近一小时展示模型 P95 和模型成功率'), [
    card('range', 'hour'),
    card('latency'),
    card('success'),
  ])
  assert.deepEqual(
    dashboardSuggestion(
      'Dashboard: hide model tokens, budget usage and pending releases for the past 7 days',
    ),
    [card('range', 'week'), card('tokens', 'false'), card('budget', 'false'), card('releases', 'false')],
  )
  assert.deepEqual(dashboardSuggestion('把我的大盘切换到最近 30 天'), [card('range', 'month')])
  assert.deepEqual(dashboardSuggestion('大盘近24小时'), [day])
  assert.deepEqual(dashboardSuggestion('大盘只看意图承接率、模型耗时 P95、模型 Token 用量'), [
    only,
    card('coverage'),
    card('latency'),
    card('tokens'),
  ])
  assert.deepEqual(dashboardSuggestion('Show task failures, tasks awaiting approval and P95 latency'), [
    card('failures'),
    card('waiting'),
    card('latency'),
  ])
})

test('语音首帧、模型延迟和预取复用率可独立调整，助手保留顺序', () => {
  const draft = proposal(only, card('tvoice'), card('reuse'), card('latency'))
  for (const prompt of [
    '大盘只看 Tvoice P95、预取复用率和模型 P95',
    '大盘只看语音首帧 P95、预取复用率和模型耗时 P95',
    'Dashboard: show only Tvoice P95, prefetch reuse rate and model P95',
  ]) {
    assert.deepEqual(dashboardSuggestion(prompt), draft.changes)
    assert.ok(localCopilot(prompt).accepts(draft))
  }
})

test('未识别完整要求、重复或冲突时不截取半句生成大盘指令', () => {
  for (const prompt of [
    '大盘只看近24小时活跃会话和未定义指标',
    '大盘近48小时显示执行任务',
    '大盘最近1小时和近7天',
    '请解释大盘意图覆盖率',
    '大盘隐藏模型成功率，显示模型成功率',
    '大盘只看活跃会话并开启上线门禁',
    '大盘只看近24小时',
    '大盘把模型 Token 隐藏',
    'active=true, minSamples=20',
    '大盘只看活跃会话、意图覆盖率、意图完成率、执行任务、待审批任务、人工接待占比、未承接意图、执行失败',
  ]) {
    assert.equal(dashboardSuggestion(prompt), undefined, prompt)
    assert.ok(localCopilot(prompt).accepts({ target: 'guide', summary: '请核对', changes: [] }), prompt)
  }
})

test('服务端和便携插件使用相同大盘字段约束，上限 8 项并复核角色', async () => {
  const plugin = new URL('../sdk/servicecat-assistant/proposal.mjs', import.meta.url)
  const { validateProposal } = await import(plugin.href)
  const max = proposal(only, day, ...metricIds.slice(0, 6).map((key) => card(key)))
  for (const value of [
    max,
    proposal(day),
    proposal(card('mode', 'edit'), card('active', 'false')),
    ...metricIds.map((key) => proposal(card(key))),
  ]) {
    assert.ok(validateProposal(value))
    assert.deepEqual(copilotSchema.parse(value), value)
    assert.ok(dashboardAllowed(value, 'admin'))
    assert.equal(
      dashboardAllowed(value, 'operator'),
      !value.changes.some((c) => ['tokens', 'budget', 'releases'].includes(c.key)),
    )
    assert.equal(dashboardAllowed(value, 'agent'), false)
  }
  for (const value of [
    proposal(only, day),
    proposal(only, card('active', 'false')),
    proposal(card('mode', 'edit')),
    proposal(...max.changes, card('latency')),
    proposal(day, day),
    proposal(card('active', 'yes')),
    proposal(card('range', 'year')),
    proposal(card('mode', 'replace')),
    proposal(card('approval', 'all')),
    proposal(card('constructor')),
    proposal(card('version', '1')),
    { ...max, target: 'policy' },
  ]) {
    assert.equal(validateProposal(value), false)
    assert.equal(copilotSchema.safeParse(value).success, false)
  }
})

test('个人助手配对以发起人权限复核大盘提案，越权拒绝后只接受一次有效草稿', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const health = await admin.download('/api/health')
  const url = new URL('/api/copilot/bridge', health.url)
  await health.text()
  const send = async (code: string, draft: CopilotProposal) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + code, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'propose', proposal: draft }),
    })
    await res.json()
    return res.status
  }
  const { code, id } = await operator.call('/copilot/pair', input)
  for (const key of ['tokens', 'budget', 'releases']) {
    assert.equal(await send(code, proposal(card('active'), card(key))), 403)
    assert.equal(await send(code, proposal(card(key, 'false'))), 403)
  }
  assert.deepEqual(await operator.call('/copilot/status', { id }), { status: 'waiting' })
  assert.equal(await send(code, expected), 200)
  assert.deepEqual((await operator.call('/copilot/status', { id })).proposal, expected)
  const pair = await admin.call('/copilot/pair', input)
  const permitted = proposal(card('tokens'), card('budget'), card('releases'))
  assert.equal(await send(pair.code, permitted), 200)
  assert.deepEqual((await admin.call('/copilot/status', { id: pair.id })).proposal, permitted)
})

test('租户模型返回大盘建议仍由服务端判权，拒绝夹带管理员指标', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  let draft = proposal(card('active'), card('tokens'))
  const server = express()
    .post('/api/chat', (_req, res) =>
      res.json({
        message: { role: 'assistant', content: JSON.stringify(draft) },
        done: true,
        prompt_eval_count: 8,
        eval_count: 14,
      }),
    )
    .listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const model = await admin.call(
    '/models',
    {
      name: '助手本地测试',
      provider: 'ollama',
      model: 'draft',
      active: true,
      stream: false,
      baseUrl: 'http://127.0.0.1:' + address.port,
    },
    201,
  )
  const payload = { ...input, modelId: model.id, prompt: '大盘显示活跃会话和模型Token' }
  await operator.call('/copilot/suggest', payload, 403)
  assert.deepEqual((await admin.call('/copilot/suggest', payload)).proposal, draft)
  draft = expected
  assert.deepEqual(
    (await operator.call('/copilot/suggest', { ...input, modelId: model.id })).proposal,
    expected,
  )
})
