import assert from 'node:assert/strict'
import express from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openStore } from '../../server/store.ts'
import { createLeaderboardRoutes } from '../../server/tau2/leaderboardRoutes.ts'
import { loadLeaderboardMatrix } from '../../server/tau2/leaderboardMatrix.ts'

const SONNET = 'claude-sonnet-4-5_sierra_2026-02-26'
const OPENAI = 'gpt-5-2_sierra_2026-02-26'
const QWEN = 'qwen3.5-397b-a17b-think_sierra_2026-03-02'
const GEMINI = 'gemini-3-flash_sierra_2026-03-02'

async function appFor(store: ReturnType<typeof openStore>) {
  const app = express().use(express.json())
  const routes = createLeaderboardRoutes({
    state: store.state,
    commitConfig: store.commitConfig,
    emit: store.emit,
  })
  app.use('/tau2', routes.router)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/tau2'
  return { base, server }
}

type ServerLike = Awaited<ReturnType<typeof appFor>>['server']

async function closeServer(server: ServerLike) {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}

test('绑定保存：已知 ID 可直接落模型配置；缺 ID 条目必须由用户填写，不自动猜', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-lb-bind-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = openStore(dataDir, false)
  t.after(() => store.close())
  const { base, server } = await appFor(store)
  t.after(() => closeServer(server))

  // Known-ID entry: save without model → official apiModel is used, no guess.
  const known = await fetch(base + '/bindings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dirId: SONNET, role: 'agent' }),
  })
  assert.equal(known.status, 200)
  const knownBinding = await known.json()
  assert.equal(knownBinding.model, 'claude-sonnet-4-5-20250929')
  const saved = store.state.models.find((m) => m.id === knownBinding.modelId)
  assert.ok(saved)
  assert.equal(saved.provider, 'anthropic')
  assert.equal(saved.kind, 'chat')

  // Needs-user-id entry: omitting model → rejected, no invented ID.
  const missing = await fetch(base + '/bindings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dirId: QWEN }),
  })
  assert.equal(missing.status, 400)
  assert.equal(store.state.models.some((m) => m.name === 'Qwen3.5-397B-A17B'), false)
})

test('绑定角色与模拟器独立：agent / simulator 分别记录，模型进入 state.models 可被运行时选择', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-lb-role-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = openStore(dataDir, false)
  t.after(() => store.close())
  const { base, server } = await appFor(store)
  t.after(() => closeServer(server))

  const sim = await fetch(base + '/bindings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dirId: OPENAI, model: 'gpt-5.2', baseUrl: 'https://api.openai.com/v1', role: 'simulator' }),
  })
  assert.equal(sim.status, 200)
  const simBinding = await sim.json()
  assert.equal(simBinding.role, 'simulator')
  assert.equal(simBinding.model, 'gpt-5.2')
  const simModel = store.state.models.find((m) => m.id === simBinding.modelId)
  assert.ok(simModel)
  assert.equal(simModel.provider, 'openai')
  assert.ok(store.state.models.some((m) => m.id === simBinding.modelId))
})

test('Vertex 原生模型绑定模拟器时明确拒绝，不保存不可执行配置', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-lb-vertex-sim-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = openStore(dataDir, false)
  t.after(() => store.close())
  const { base, server } = await appFor(store)
  t.after(() => closeServer(server))
  const res = await fetch(base + '/bindings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dirId: GEMINI, role: 'simulator' }),
  })
  assert.equal(res.status, 409)
  assert.match((await res.json()).error, /仅支持客服 Agent/)
  assert.equal(store.state.models.length, 0)
  assert.equal(store.state.matrixBindings?.length ?? 0, 0)
})

test('绑定与模型配置经 commitConfig 落库，重开工作区后留存；审计事件记录血缘', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-lb-persist-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = openStore(dataDir, false)
  const { base, server } = await appFor(store)
  t.after(() => closeServer(server))

  const res = await fetch(base + '/bindings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dirId: SONNET, model: 'claude-sonnet-4-5-20250929', role: 'agent' }),
  })
  assert.equal(res.status, 200)
  const binding = await res.json()

  store.close()

  // Reopen the same directory: binding and its ModelConfig survive restart.
  const reopened = openStore(dataDir, false)
  t.after(() => reopened.close())
  assert.ok(reopened.state.matrixBindings?.some((b) => b.dirId === SONNET && b.modelId === binding.modelId))
  assert.ok(reopened.state.models.some((m) => m.id === binding.modelId && m.provider === 'anthropic'))

  // Audit lineage carried the entry and model id.
  const audit = reopened.state.events.filter((e) => e.type === 'tau2.binding.saved')
  assert.ok(audit.some((e) => e.data.dirId === SONNET && e.data.modelId === binding.modelId))
})

test('绑定校验：空/缺模型 ID 与未知条目被路由层拒绝，不产生模型配置', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-lb-invalid-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = openStore(dataDir, false)
  t.after(() => store.close())
  const { base, server } = await appFor(store)
  t.after(() => closeServer(server))

  const attempts = [
    // Needs-user-id entry, model omitted entirely.
    { dirId: QWEN, model: '' },
    // Needs-user-id entry, whitespace-only model.
    { dirId: QWEN, model: '   ' },
    // Known-ID entry, explicit empty model overrides the official ID.
    { dirId: SONNET, model: '' },
    // Unknown dirId is not a matrix entry.
    { dirId: 'does-not-exist', model: 'x' },
  ]
  for (const body of attempts) {
    const res = await fetch(base + '/bindings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.ok([400, 404].includes(res.status), `unexpected status ${res.status} for ${JSON.stringify(body)}`)
  }
  // No ModelConfig or binding survived any rejected attempt.
  assert.equal(store.state.models.length, 0)
  assert.equal(store.state.matrixBindings?.length ?? 0, 0)
})

test('解除绑定：删除后模型配置与绑定同时移除，审计记录血缘', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-lb-remove-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = openStore(dataDir, false)
  t.after(() => store.close())
  const { base, server } = await appFor(store)
  t.after(() => closeServer(server))

  const saved = await fetch(base + '/bindings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dirId: SONNET, model: 'claude-sonnet-4-5-20250929', role: 'agent' }),
  })
  assert.equal(saved.status, 200)
  const binding = await saved.json()

  const removed = await fetch(base + '/bindings/' + SONNET, { method: 'DELETE' })
  assert.equal(removed.status, 200)
  assert.equal(store.state.matrixBindings?.length ?? 0, 0)
  assert.equal(store.state.models.some((m) => m.id === binding.modelId), false)
  assert.equal(store.state.matrixBindings?.some((b) => b.dirId === SONNET), false)
  const audit = store.state.events.filter((e) => e.type === 'tau2.binding.removed')
  assert.ok(audit.some((e) => e.data.modelId === binding.modelId && e.data.dirId === SONNET))
})

test('矩阵投影：官方参考分数不被本地绑定状态覆盖，真实联通保持未验证', async () => {
  const matrix = loadLeaderboardMatrix()
  const byId = Object.fromEntries(matrix.primary.map((e) => [e.dirId, e]))
  for (const entry of matrix.primary) {
    assert.equal(entry.adapter.realConnected, false)
    assert.ok(entry.overall)
  }
  assert.equal(byId[SONNET].apiModel, 'claude-sonnet-4-5-20250929')
  assert.equal(byId[QWEN].apiModel, null)
})
