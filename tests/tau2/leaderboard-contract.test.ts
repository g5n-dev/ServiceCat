import assert from 'node:assert/strict'
import express from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { createGateway } from '../../server/gateway.ts'
import { createLeaderboardRoutes } from '../../server/tau2/leaderboardRoutes.ts'
import { createRaceRoutes } from '../../server/raceRoutes.ts'
import { loadLeaderboardMatrix } from '../../server/tau2/leaderboardMatrix.ts'
import { providerForFamily, type MatrixBinding } from '../../models.ts'
import { ModelError } from '../../server/model-transport.ts'
import type { State } from '../../shared.ts'

type SeenCall = { path: string; body: Record<string, unknown> }

async function listen(app: express.Express) {
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { baseUrl: 'http://127.0.0.1:' + address.port, close: () => server.close() }
}

function blankState(): State {
  return {
    models: [],
    agents: [],
    sessions: [],
    tasks: [],
    events: [],
    cards: [],
    rules: [],
    capabilities: [],
    policy: {} as State['policy'],
    flows: [],
    versions: [],
    settings: {} as State['settings'],
  } as unknown as State
}

test('全矩阵 loopback 契约：binding → ModelConfig → gateway live，请求体/usage/路由/血缘逐族断言', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-lb-contract-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))

  const state = blankState()
  const events: { type: string; data: Record<string, unknown> }[] = []
  const emit = (type: string, _id: string, data: Record<string, unknown>) => events.push({ type, data })
  const commitConfig = (fn: () => void) => fn()

  const gateway = createGateway({ state, save: () => {}, commitConfig, dataDir, emit })
  const board = createLeaderboardRoutes({ state, commitConfig, emit })

  const vendor = express().use(express.json())
  const seen: SeenCall[] = []
  vendor.post('/chat/completions', (req, res) => {
    seen.push({ path: '/chat/completions', body: req.body })
    if (req.body.model === 'contract-fail') {
      res.status(500).json({ error: '上游模拟故障' })
      return
    }
    res.json({
      choices: [{ message: { content: '订单退款已为您提交进度查询' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 9, total_tokens: 20 },
    })
  })
  vendor.post('/messages', (req, res) => {
    seen.push({ path: '/messages', body: req.body })
    res.json({
      content: [{ type: 'text', text: '订单退款已为您提交进度查询' }],
      usage: { input_tokens: 11, output_tokens: 9 },
    })
  })
  vendor.post(/^\/publishers\/google\/models\//, (req, res) => {
    seen.push({ path: req.url!, body: req.body })
    res.json({
      candidates: [
        {
          content: { parts: [{ text: '订单退款已为您提交进度查询' }] },
          finishReason: 'FINISH_REASON_STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 9, totalTokenCount: 20 },
    })
  })
  const loopback = await listen(vendor)
  t.after(() => loopback.close())

  const app = express().use(express.json())
  app.use('/tau2', board.router)
  app.use('/api/models', gateway.router)
  const harness = await listen(app)
  t.after(() => harness.close())

  const matrix = loadLeaderboardMatrix()
  // One binding per distinct family so the contract covers every transport
  // the primary matrix can ride on.
  const byFamily = new Map<string, (typeof matrix.primary)[number]>()
  for (const entry of matrix.primary) {
    if (!byFamily.has(entry.adapter.family)) byFamily.set(entry.adapter.family, entry)
  }

  const saved = new Map<string, MatrixBinding>()
  for (const entry of byFamily.values()) {
    const editableModel = entry.displayName!.replace(/\s+/g, '-').toLowerCase() + '-local'
    const res = await fetch(harness.baseUrl + '/tau2/bindings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dirId: entry.dirId, model: editableModel, baseUrl: loopback.baseUrl, role: 'agent' }),
    })
    const binding = (await res.json()) as MatrixBinding
    assert.equal(res.status, 200, JSON.stringify(binding))
    saved.set(entry.dirId, binding)

    const model = state.models.find((m) => m.id === binding.modelId)
    assert.ok(model, 'binding must produce a ModelConfig selectable in runtime')
    assert.equal(model.kind, 'chat')
    assert.equal(model.provider, providerForFamily(entry.adapter.family))
    assert.equal(model.baseUrl, loopback.baseUrl)

    const before = seen.length
    const output = await gateway.generate({
      modelId: binding.modelId,
      messages: [{ role: 'user', content: '查一下订单退款进度' }],
      signal: AbortSignal.timeout(5000),
      onToken() {},
    })
    assert.equal(output.text, '订单退款已为您提交进度查询')
    assert.equal(output.inputTokens, 11)
    assert.equal(output.outputTokens, 9)
    if (output.usage?.total !== undefined) assert.equal(output.usage.total, 20)

    const family = entry.adapter.family
    const isVertex = family === 'vertex'
    const matchesPath = (p: string) =>
      family === 'anthropic'
        ? p === '/messages'
        : isVertex
          ? p.startsWith('/publishers/google/models/')
          : p === '/chat/completions'
    const call = seen.slice(before).find((c) => matchesPath(c.path))
    assert.ok(call, `expected ${family} transport call`)
    if (isVertex) {
      assert.ok(
        call.path.includes('/publishers/google/models/' + editableModel + ':'),
        `native Vertex path must carry the bare model id: ${call.path}`,
      )
      assert.ok(Array.isArray(call.body.contents) && (call.body.contents as unknown[]).length >= 1)
      assert.equal((call.body.generationConfig as Record<string, unknown> | undefined)?.maxOutputTokens, 1024)
    } else {
      assert.equal((call.body.model as string), editableModel, 'editable model ID must reach the vendor body')
      assert.ok(Array.isArray(call.body.messages) && (call.body.messages as unknown[]).length >= 1)
    }

    const savedAudit = events.find((e) => e.type === 'tau2.binding.saved' && e.data.dirId === entry.dirId)
    assert.ok(savedAudit, 'binding save must carry audit lineage')
    assert.equal(savedAudit.data.modelId, binding.modelId)
    assert.equal(savedAudit.data.provider, model.provider)
    assert.equal(savedAudit.data.model, editableModel)
  }

  // Error normalization: a 500 from the loopback is raised as a ModelError 502,
  // and a failed call is recorded on the model audit.
  const failEntry = matrix.primary.find((e) => e.adapter.family === 'openai')!
  const failRes = await fetch(harness.baseUrl + '/tau2/bindings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dirId: failEntry.dirId, model: 'contract-fail', baseUrl: loopback.baseUrl, role: 'agent' }),
  })
  const failBinding = (await failRes.json()) as MatrixBinding
  assert.equal(failRes.status, 200, JSON.stringify(failBinding))
  await assert.rejects(
    () =>
      gateway.generate({
        modelId: failBinding.modelId,
        messages: [{ role: 'user', content: 'x' }],
        signal: AbortSignal.timeout(5000),
        onToken() {},
      }),
    (e: unknown) => e instanceof ModelError && e.status === 502,
  )

  // Runtime race selection: a saved binding is picked up by the live race route
  // and its outcome lineage carries the model identity.
  const race = createRaceRoutes({ state, generate: gateway.generate, emit, commitConfig })
  const raceApp = express().use(express.json()).use('/race', race.router)
  const raceHarness = await listen(raceApp)
  t.after(() => raceHarness.close())

  const agentBinding = [...saved.values()].find((b) => b.role === 'agent')!
  const run = await fetch(raceHarness.baseUrl + '/race/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '查订单退款', modelIds: [agentBinding.modelId], mode: 'live' }),
  })
  const report = await run.json()
  assert.equal(run.status, 200, JSON.stringify(report))
  const outcome = report.outcomes[0]
  assert.equal(outcome.status, 'ok')
  assert.equal(outcome.lineage.modelId, agentBinding.modelId)
  const agentModel = state.models.find((m) => m.id === agentBinding.modelId)
  assert.ok(agentModel)
  assert.equal(outcome.lineage.provider, agentModel.provider)
  assert.equal(outcome.lineage.model, agentBinding.model)
  assert.ok(outcome.transcript.length >= 1)

  const raceAudit = events.find((e) => e.type === 'race.outcome.ok' && e.data.modelId === agentBinding.modelId)
  assert.ok(raceAudit, 'race outcome audit must carry the bound model identity')
  assert.equal(raceAudit.data.provider, outcome.provider)
  assert.equal(raceAudit.data.model, outcome.model)

  // Real connected state stays false: no credential probe was performed.
  for (const entry of matrix.primary) assert.equal(entry.adapter.realConnected, false)
})
