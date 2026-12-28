import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { test, type TestContext } from 'node:test'
import { ModelError } from '../server/model-transport.ts'
import { createGateway } from '../server/gateway.ts'
import { openStore } from '../server/store.ts'
import { createRaceRoutes } from '../server/raceRoutes.ts'
import { replaySealedReport, runRace, summarizeGate, type RaceModel } from '../server/race.ts'
import { defaultFixtureScripts, fixtureTransport } from '../server/raceFixtures.ts'
import type { Generate, ModelConfig } from '../models.ts'
import type { State } from '../shared.ts'

const models = (): RaceModel[] => [
  { id: 'm-openai', provider: 'openai', model: 'graceful-1', baseUrl: 'local-fixture', kind: 'chat' },
  { id: 'm-anthropic', provider: 'anthropic', model: 'claude-fix', baseUrl: 'local-fixture', kind: 'chat' },
  { id: 'm-error', provider: 'openai', model: 'broken', baseUrl: 'local-fixture', kind: 'chat' },
  { id: 'm-timeout', provider: 'ollama', model: 'slow', baseUrl: 'local-fixture', kind: 'chat' },
]

function countingTransport(calls: string[]): Generate {
  return async (args) => {
    calls.push(args.modelId)
    if (args.modelId === 'm-error') throw new ModelError('夹具模拟上游 500', 502)
    if (args.modelId === 'm-timeout') throw new ModelError('夹具模拟调用超时', 504)
    const reply = args.modelId === 'm-anthropic' ? '订单' : '订单退款已为您提交进度查询'
    return { text: reply, inputTokens: 5, outputTokens: 7, usage: { input: 5, output: 7, total: 12 } }
  }
}

test('竞跑隔离 · 单 provider 失败不污染其他结果，错误与模型维度进入血缘', async () => {
  const calls: string[] = []
  const report = await runRace({
    models: models(),
    input: { user: '查订单退款', expected: { keywords: ['订单', '退款'] } },
    transport: countingTransport(calls),
  })
  assert.deepEqual(calls.sort(), ['m-anthropic', 'm-error', 'm-openai', 'm-timeout'])
  assert.equal(report.outcomes.length, 4)
  const byId = Object.fromEntries(report.outcomes.map((o) => [o.modelId, o]))
  assert.equal(byId['m-openai'].status, 'ok')
  assert.equal(byId['m-anthropic'].status, 'ok')
  assert.equal(byId['m-error'].status, 'error')
  assert.equal(byId['m-error'].errorKind, 'error')
  assert.match(byId['m-error'].error!, /500/)
  assert.equal(byId['m-timeout'].status, 'timeout')
  assert.equal(byId['m-timeout'].errorKind, 'timeout')
  // Sibling successes keep their text and tokens untouched.
  assert.equal(byId['m-openai'].text, '订单退款已为您提交进度查询')
  assert.equal(byId['m-openai'].tokens?.total, 12)
  assert.equal(byId['m-error'].text, '')
  for (const outcome of report.outcomes) {
    assert.equal(outcome.lineage.reportId, report.reportId)
    assert.ok(outcome.lineage.outcomeId)
    assert.ok(outcome.lineage.modelId)
    assert.ok(outcome.lineage.provider)
    assert.ok(outcome.lineage.model)
    assert.ok(/^[a-f0-9]{64}$/.test(outcome.lineage.inputHash))
  }
})

test('评分排序 · 名次来自可机读得分而非人工偏好列表', async () => {
  const calls: string[] = []
  const report = await runRace({
    // Input order is deliberately reversed relative to expected ranking.
    models: [...models()].reverse(),
    input: { user: '查订单退款', expected: { keywords: ['订单', '退款'] } },
    transport: countingTransport(calls),
  })
  const ranked = report.ranking.map((r) => r.modelId)
  assert.equal(ranked[0], 'm-openai')
  assert.equal(ranked[1], 'm-anthropic')
  assert.ok(ranked.indexOf('m-error') > ranked.indexOf('m-anthropic'))
  for (const entry of report.ranking) {
    assert.ok(typeof entry.score === 'number' && entry.score >= 0 && entry.score <= 1)
    assert.ok(Object.keys(entry.dimensionScores).includes('contract'))
  }
  // Contract score reflects keyword match: full reply beats the partial one.
  const openai = report.ranking.find((r) => r.modelId === 'm-openai')!
  const partial = report.ranking.find((r) => r.modelId === 'm-anthropic')!
  assert.ok(openai.dimensionScores.contract > partial.dimensionScores.contract)
})

test('回放 · 密封报告不再调用传输，不产生业务写，血缘保持不变', async () => {
  const calls: string[] = []
  const original = await runRace({
    models: models().slice(0, 2),
    input: { user: '查订单退款', expected: { keywords: ['订单'] } },
    transport: countingTransport(calls),
  })
  const before = calls.length
  const replay = replaySealedReport(original)
  assert.equal(calls.length, before)
  assert.equal(replay.replayOf, original.reportId)
  assert.equal(replay.originReportId, original.reportId)
  assert.equal(replay.live, false, '密封回放不得再标记为实时调用')
  assert.equal(replay.transport, 'sealed')
  const nested = replaySealedReport(replay)
  assert.equal(nested.replayOf, replay.reportId)
  assert.equal(nested.originReportId, original.reportId, '再回放仍须定位最初原始报告')
  assert.deepEqual(
    replay.outcomes.map((o) => o.lineage),
    original.outcomes.map((o) => o.lineage),
  )
  replay.outcomes[0].text = '篡改'
  assert.notEqual(original.outcomes[0].text, '篡改')
  assert.throws(() => replaySealedReport({ ...original, sealed: false } as unknown as typeof original), /密封/)
})

test('路由 · 离线夹具竞跑、报告获取、回放与门禁非零失败语义', async (t: TestContext) => {
  const state = {
    models: [],
    sessions: [],
    tasks: [],
    evaluations: [],
    badCases: [],
    agents: [{ id: 'mia', enabled: true }],
    rules: [{ type: 'order.query' }],
  } as unknown as State
  const events: { type: string; data: Record<string, unknown> }[] = []
  const race = createRaceRoutes({
    state,
    generate: fixtureTransport(defaultFixtureScripts),
    emit: (type, _id, data) => events.push({ type, data }),
    commitConfig: (fn) => fn(),
  })
  const app = express().use(express.json()).use('/race', race.router)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await new Promise((resolve) => server.once('listening', resolve))
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/race'
  const models: ModelConfig[] = [
    { id: 'fixture-good-a', name: 'good-a', provider: 'openai', model: 'good-a', baseUrl: 'local', kind: 'chat', active: true, hasKey: false, timeoutMs: 1000, maxTokens: 1024, stream: true },
    { id: 'fixture-good-b', name: 'good-b', provider: 'anthropic', model: 'good-b', baseUrl: 'local', kind: 'chat', active: true, hasKey: false, timeoutMs: 1000, maxTokens: 1024, stream: true },
    { id: 'fixture-flaky', name: 'flaky', provider: 'ollama', model: 'flaky', baseUrl: 'local', kind: 'chat', active: true, hasKey: false, timeoutMs: 1000, maxTokens: 1024, stream: true },
  ]
  state.models = models

  const run = await fetch(base + '/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '查订单退款', expected: { keywords: ['订单', '退款'] }, mode: 'offline' }),
  })
  assert.equal(run.status, 200)
  const report = await run.json()
  assert.equal(report.transport, 'fixture')
  assert.equal(state.sessions.length, 0)
  assert.equal(state.tasks.length, 0)

  const started = events.find((e) => e.type === 'race.run.started')!
  const startedData = started.data as { inputHash: string; modelIds: string[] }
  assert.ok(/^[a-f0-9]{64}$/.test(startedData.inputHash))
  assert.deepEqual(startedData.modelIds, models.map((m) => m.id))
  const outcomeEvents = events.filter((e) => e.type.startsWith('race.outcome.'))
  assert.equal(outcomeEvents.length, 3)
  for (const event of outcomeEvents) {
    const data = event.data as { modelId: string; provider: string; model: string; scores: { contract: number } }
    assert.ok(data.modelId)
    assert.ok(data.provider)
    assert.ok(data.model)
    assert.ok(typeof data.scores.contract === 'number')
  }

  const fetched = await fetch(base + '/reports/' + report.reportId)
  assert.equal(fetched.status, 200)
  const replay = await fetch(base + '/replay/' + report.reportId, { method: 'POST' })
  const replayBody = await replay.json()
  assert.equal(replayBody.replayOf, report.reportId)
  assert.equal(events.some((e) => e.type === 'race.replayed'), true)
  const missing = await fetch(base + '/reports/does-not-exist')
  assert.equal(missing.status, 404)

  const gate = await (
    await fetch(base + '/gate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelIds: ['fixture-good-a', 'fixture-good-b'] }),
    })
  ).json()
  assert.equal(gate.exitCode, 0)
  assert.equal(gate.passed, true)

  const flaky = await (
    await fetch(base + '/gate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scripts: {
          'fixture-good-a': { error: '上游 500' },
          'fixture-good-b': { reply: '订单' },
          'fixture-flaky': { kind: 'timeout' },
        },
      }),
    })
  ).json()
  assert.equal(flaky.exitCode, 1)
  assert.equal(flaky.passed, false)

  const empty = await (
    await fetch(base + '/gate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scripts: {} }) })
  ).json()
  assert.equal(empty.exitCode, 3)

  // 失败 outcome 提升为回归：持久化 badcase + 正式用例，实际重跑并带血缘链接。
  const failed = report.outcomes.find((o: { status: string; outcomeId: string; modelId: string }) => o.status !== 'ok')!
  const regressionUrl = `${base}/reports/${report.reportId}/outcomes/${failed.outcomeId}/regression`
  const promoted = await (
    await fetch(regressionUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  ).json()
  assert.ok(promoted.badcase.id)
  assert.equal(promoted.evaluation.origin.kind, 'race')
  assert.equal(promoted.evaluation.origin.outcomeId, failed.outcomeId)
  assert.equal((state.badCases ?? []).length, 1)
  const bc = state.badCases![0]
  assert.equal(bc.race?.reportId, report.reportId)
  assert.equal(bc.race?.modelId, failed.modelId)
  assert.equal(bc.race?.inputHash, report.inputHash)
  assert.ok(promoted.link.includes(bc.id))
  assert.ok(typeof promoted.rerun.status === 'string')
  assert.ok(events.some((e) => e.type === 'race.regression.promoted'))
  // 重复提升不重复收录。
  const again = await fetch(regressionUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(again.status, 200)
  assert.equal((state.badCases ?? []).length, 1)
})

test('回归血缘持久化 · badcase/evaluation 经 commitConfig 落 SQLite，重开工作区后保留；报告 durable 投影见 race-persistence 用例', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-race-persist-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = openStore(dataDir, false)
  store.state.agents = [{ id: 'mia', enabled: true }] as typeof store.state.agents
  store.state.rules = [{ type: 'order.query' }] as typeof store.state.rules
  const app = express().use(express.json())
  const race = createRaceRoutes({
    state: store.state,
    generate: fixtureTransport(defaultFixtureScripts),
    emit: store.emit,
    commitConfig: store.commitConfig,
  })
  app.use('/race', race.router)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
    store.close()
  })
  await new Promise((resolve) => server.once('listening', resolve))
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/race'
  store.state.models = [
    { id: 'persist-flaky', name: 'f', provider: 'openai', model: 'f', baseUrl: 'local', kind: 'chat', active: true, hasKey: false, timeoutMs: 1000, maxTokens: 1024, stream: true },
  ]
  const run = await (
    await fetch(base + '/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '查订单退款', expected: { keywords: ['订单', '退款'] }, mode: 'offline' }),
    })
  ).json()
  const failed = run.outcomes[0]
  const promoted = await (
    await fetch(base + `/reports/${run.reportId}/outcomes/${failed.outcomeId}/regression`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
  ).json()
  assert.ok(promoted.badcase.id)

  // Reopen the same workspace directory: the badcase and formal evaluation
  // must survive a process restart because they went through commitConfig.
  store.close()
  const reopened = openStore(dataDir, false)
  const bc = (reopened.state.badCases ?? []).find((c) => c.race?.reportId === run.reportId)
  assert.ok(bc, '重开后 badcase 血缘保留')
  assert.equal(bc!.race!.modelId, failed.modelId)
  assert.equal(bc!.race!.outcomeId, failed.outcomeId)
  const ev = (reopened.state.evaluations ?? []).find((e) => e.origin?.kind === 'race')
  assert.ok(ev, '重开后正式用例保留')
  assert.equal(ev!.origin!.kind, 'race')
  reopened.close()

  // The badcase and formal evaluation survive a restart through commitConfig.
  // The durable race report projection (SQLite) and cross-restart replay/rerun
  // recovery are covered in race-persistence.test.ts; here the router is a
  // process-only in-memory projection.
  const freshRace = createRaceRoutes({
    state: reopened.state,
    generate: fixtureTransport(),
    emit: reopened.emit,
    commitConfig: reopened.commitConfig,
  })
  assert.equal(typeof freshRace.close, 'function')
})

test('实时传输 · 经现有网关按协议分发到 OpenAI 兼容 / Anthropic / Ollama', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-race-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const vendor = express().use(express.json())
  const seen: Record<string, { system?: string; model?: string }> = {}
  vendor.post('/chat/completions', (req, res) => {
    seen.openai = req.body
    res.json({ choices: [{ message: { content: '订单退款进度' } }], usage: { prompt_tokens: 4, completion_tokens: 5 } })
  })
  vendor.post('/messages', (req, res) => {
    seen.anthropic = req.body
    res.json({ content: [{ type: 'text', text: '订单退款进度' }], usage: { input_tokens: 4, output_tokens: 5 } })
  })
  vendor.post('/api/chat', (req, res) => {
    seen.ollama = req.body
    res.json({ message: { content: '订单退款进度' }, done: true, prompt_eval_count: 4, eval_count: 5 })
  })
  const server = vendor.listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await new Promise((resolve) => server.once('listening', resolve))
  const baseUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const deps = { state: { models: [], agents: [] } as unknown as State, save() {}, dataDir }
  const gateway = createGateway(deps)
  deps.state.models = [
    { id: 'live-openai', name: 'g-1', provider: 'openai', model: 'g-1', baseUrl, kind: 'chat', active: true, hasKey: false, timeoutMs: 1000, maxTokens: 1024, stream: true },
    { id: 'live-anthropic', name: 'c-1', provider: 'anthropic', model: 'c-1', baseUrl, kind: 'chat', active: true, hasKey: false, timeoutMs: 1000, maxTokens: 1024, stream: true },
    { id: 'live-ollama', name: 'o-1', provider: 'ollama', model: 'o-1', baseUrl, kind: 'chat', active: true, hasKey: false, timeoutMs: 1000, maxTokens: 1024, stream: true },
  ]
  const report = await runRace({
    models: deps.state.models,
    input: { system: '接待客户', user: '查订单退款' },
    transport: gateway.generate,
  })
  assert.equal(report.outcomes.length, 3)
  for (const outcome of report.outcomes) assert.equal(outcome.status, 'ok', outcome.error)
  assert.ok(seen.openai)
  assert.ok(seen.anthropic)
  assert.ok(seen.ollama)
  assert.equal(seen.anthropic.system, '接待客户')
  assert.equal(seen.ollama.model, 'o-1')
})

test('CLI 门禁 · 离线场景退出码 0 / 1 / 3，产物不携带凭证', () => {
  const loader = process.execArgv.includes('--experimental-transform-types')
    ? ['--experimental-transform-types']
    : ['--import', 'tsx']
  const run = (scenario: string, artifactDir?: string) => {
    const args = [...loader, 'scripts/race-gate.ts', '--scenario', scenario]
    if (artifactDir) args.push('--artifact-dir', artifactDir)
    try {
      const stdout = execFileSync(process.execPath, args, { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] })
      return { code: 0, stdout }
    } catch (error) {
      const err = error as { status: number; stdout: string }
      return { code: err.status ?? 1, stdout: err.stdout }
    }
  }
  const goodDir = mkdtempSync(join(tmpdir(), 'race-gate-good-'))
  const good = run('good', goodDir)
  assert.equal(good.code, 0)
  const goodReport = JSON.parse(good.stdout)
  assert.equal(goodReport.exitCode, 0)
  const flaky = run('flaky')
  assert.equal(flaky.code, 1)
  assert.equal(JSON.parse(flaky.stdout).exitCode, 1)
  const empty = run('empty')
  assert.equal(empty.code, 3)
  assert.doesNotMatch(good.stdout, /Bearer |sk-|secret|password/i)
  rmSync(goodDir, { recursive: true, force: true })
})

test('评分不变量 · 非有限 token 计数与回退时钟不产生 NaN/Infinity 分数，排序确定', async () => {
  const pathological: Generate = async (args) => {
    if (args.modelId === 'm-nan') {
      return { text: '订单退款', inputTokens: NaN, outputTokens: NaN, usage: { input: NaN, output: NaN, total: NaN } }
    }
    if (args.modelId === 'm-inf') {
      return { text: '订单退款', inputTokens: Infinity, outputTokens: Infinity, usage: { input: Infinity, output: Infinity, total: Infinity } }
    }
    return { text: '订单退款已为您提交进度查询', inputTokens: 5, outputTokens: 7, usage: { input: 5, output: 7, total: 12 } }
  }
  const counter: RaceModel[] = [
    { id: 'm-normal', provider: 'openai', model: 'normal-1', baseUrl: 'local-fixture', kind: 'chat' },
    { id: 'm-nan', provider: 'openai', model: 'nan-1', baseUrl: 'local-fixture', kind: 'chat' },
    { id: 'm-inf', provider: 'openai', model: 'inf-1', baseUrl: 'local-fixture', kind: 'chat' },
  ]
  // A decreasing clock forces finishedAt < startedAt; the engine must clamp
  // negative elapsed time to 0 rather than leaking it into latency scoring.
  let tick = 1_000_000
  const run = () =>
    runRace({
      models: counter,
      input: { user: '查订单退款', expected: { keywords: ['订单', '退款'] } },
      transport: pathological,
      clock: () => (tick -= 1),
    })
  const [a, b] = [await run(), await run()]
  for (const report of [a, b]) {
    for (const outcome of report.outcomes) {
      assert.ok(outcome.durationMs >= 0, `${outcome.modelId} negative durationMs: ${outcome.durationMs}`)
      for (const [dim, value] of Object.entries(outcome.scores)) {
        assert.ok(Number.isFinite(value), `${outcome.modelId}.${dim} non-finite: ${value}`)
        assert.ok(value >= 0 && value <= 1, `${outcome.modelId}.${dim} out of [0,1]: ${value}`)
      }
    }
    for (const entry of report.ranking) {
      assert.ok(Number.isFinite(entry.score), `ranking ${entry.modelId} non-finite score: ${entry.score}`)
      assert.ok(entry.score >= 0 && entry.score <= 1)
      for (const value of Object.values(entry.dimensionScores)) {
        assert.ok(Number.isFinite(value) && value >= 0 && value <= 1)
      }
    }
  }
  // Deterministic ordering: identical inputs produce the same rank order twice.
  assert.deepEqual(a.ranking.map((r) => r.modelId), b.ranking.map((r) => r.modelId))
})

test('汇总门禁 · 无成功结果判证据不足，全部达标才通过', () => {
  const report = (status: 'ok' | 'error', contract: number) =>
    ({
      outcomes: [
        {
          modelId: 'a',
          provider: 'openai',
          model: 'a',
          status,
          scores: { contract, completeness: 1, cost: 1, latency: 1 },
          durationMs: 10,
        },
      ],
      ranking: [],
      gate: { code: 'pass', reason: '', counts: { ok: 1, error: 0, timeout: 0, abort: 0 }, gateDimensions: [] },
    }) as never
  const ok = summarizeGate([report('ok', 1)], { contract: 0.6, completeness: 0.5 })
  assert.equal(ok.exitCode, 0)
  const none = summarizeGate([report('error', 0)], { contract: 0.6, completeness: 0.5 })
  assert.equal(none.exitCode, 3)
})
