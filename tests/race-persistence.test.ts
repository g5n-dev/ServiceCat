import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { openStore } from '../server/store.ts'
import { createRaceRoutes } from '../server/raceRoutes.ts'
import { defaultFixtureScripts, fixtureTransport } from '../server/raceFixtures.ts'
import type { ModelConfig } from '../models.ts'
import type { State } from '../shared.ts'

function seedModels(): ModelConfig[] {
  return [
    { id: 'fixture-good-a', name: 'good-a', provider: 'openai', model: 'good-a', baseUrl: 'local', kind: 'chat', active: true, hasKey: false, timeoutMs: 1000, maxTokens: 1024, stream: true },
    { id: 'fixture-good-b', name: 'good-b', provider: 'anthropic', model: 'good-b', baseUrl: 'local', kind: 'chat', active: true, hasKey: false, timeoutMs: 1000, maxTokens: 1024, stream: true },
    { id: 'fixture-flaky', name: 'flaky', provider: 'ollama', model: 'flaky', baseUrl: 'local', kind: 'chat', active: true, hasKey: false, timeoutMs: 1000, maxTokens: 1024, stream: true },
  ]
}

type MountDeps = {
  state: State
  generate: ReturnType<typeof fixtureTransport>
  emit: (type: string, sessionId: string, data: Record<string, unknown>) => void
  commitConfig: (fn: () => void) => void
  dataDir: string
}

async function mount(deps: MountDeps) {
  const race = createRaceRoutes(deps)
  const app = express().use(express.json()).use('/race', race.router)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/race'
  return {
    base,
    async close() {
      race.close()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function runOffline(base: string) {
  const res = await fetch(base + '/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '查订单退款', expected: { keywords: ['订单', '退款'] }, mode: 'offline' }),
  })
  assert.equal(res.status, 200)
  return res.json()
}

test('持久化与重启恢复 · 原始报告/回放/回归 rerun 跨重开可读取，血缘不丢失', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-race-durable-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))

  const store = openStore(dataDir, false)
  store.state.agents = [{ id: 'mia', enabled: true }] as typeof store.state.agents
  store.state.rules = [{ type: 'order.query' }] as typeof store.state.rules
  store.state.models = seedModels()
  const phase1 = await mount({
    state: store.state,
    generate: fixtureTransport(defaultFixtureScripts),
    emit: store.emit,
    commitConfig: store.commitConfig,
    dataDir,
  })

  const report1 = await runOffline(phase1.base)
  const failed = report1.outcomes.find((o: { status: string }) => o.status !== 'ok')!
  assert.ok(failed, '夹具应产生一个失败 outcome')

  const promote = await (
    await fetch(`${phase1.base}/reports/${report1.reportId}/outcomes/${failed.outcomeId}/regression`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
  ).json()
  const rerunReportId: string = promote.rerunReportId
  assert.ok(rerunReportId)
  assert.equal(promotedBadcaseRace(promote.badcase).reportId, report1.reportId)
  assert.equal(promote.evaluation.origin.kind, 'race')

  // Close phase 1: workspace store and the durable race store release their DBs.
  await phase1.close()
  store.close()

  // Reopen the same directory as a fresh process would.
  const reopened = openStore(dataDir, false)
  const phase2 = await mount({
    state: reopened.state,
    generate: fixtureTransport(),
    emit: reopened.emit,
    commitConfig: reopened.commitConfig,
    dataDir,
  })
  t.after(async () => {
    await phase2.close()
    reopened.close()
  })

  // Original report is readable from the reopened durable store.
  const list = await (await fetch(phase2.base + '/reports')).json()
  assert.ok(list.some((r: { reportId: string }) => r.reportId === report1.reportId), '原始报告跨重开存在')
  const originalAgain = await (await fetch(phase2.base + '/reports/' + report1.reportId)).json()
  assert.equal(originalAgain.reportId, report1.reportId)
  assert.equal(originalAgain.inputHash, report1.inputHash)
  assert.equal(originalAgain.outcomes.length, report1.outcomes.length)

  // Fresh rerun report survives the restart and points back to the sealed original.
  const rerunAgain = await (await fetch(phase2.base + '/reports/' + rerunReportId)).json()
  assert.equal(rerunAgain.reportId, rerunReportId)
  assert.deepEqual(rerunAgain.rerunOf, { reportId: report1.reportId, outcomeId: failed.outcomeId })

  // Regression link graph is queryable after restart and still points at the rerun.
  const links = await (await fetch(phase2.base + '/reports/' + report1.reportId + '/links')).json()
  assert.equal(links.length, 1)
  assert.equal(links[0].rerunReportId, rerunReportId)
  assert.equal(links[0].originOutcomeId, failed.outcomeId)
  assert.equal(links[0].rerunAvailable, true)

  // Replaying the original after restart produces a distinct replay report;
  // the sealed original stays intact and is not overwritten.
  const replayRes = await fetch(phase2.base + '/replay/' + report1.reportId, { method: 'POST' })
  const replay = await replayRes.json()
  assert.equal(replay.replayOf, report1.reportId)
  assert.notEqual(replay.reportId, report1.reportId)
  // The replay itself is persisted and readable from the durable store.
  const replayAgain = await (await fetch(phase2.base + '/reports/' + replay.reportId)).json()
  assert.equal(replayAgain.reportId, replay.reportId)
  assert.equal(replayAgain.replayOf, report1.reportId)
  const originalAfterReplay = await (await fetch(phase2.base + '/reports/' + report1.reportId)).json()
  assert.equal(originalAfterReplay.reportId, report1.reportId)
  assert.equal(originalAfterReplay.outcomes.length, report1.outcomes.length)

  // Workspace-side badcase/evaluation lineage survives too.
  const bc = reopened.state.badCases?.find((c) => c.race?.reportId === report1.reportId)
  assert.ok(bc, '重开后 badcase 血缘保留')
  assert.equal(bc!.race!.outcomeId, failed.outcomeId)
  assert.equal(bc!.rerunReportId, rerunReportId)
  const ev = reopened.state.evaluations.find((e) => e.origin?.kind === 'race')
  assert.ok(ev, '重开后正式用例保留')
})

function promotedBadcaseRace(badcase: { race?: { reportId: string } }) {
  return badcase.race!
}

test('回放隔离 · 回放拥有新 reportId，原 outcome/lineage/inputHash 不变且不被覆盖', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-race-replay-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = openStore(dataDir, false)
  store.state.models = seedModels()
  store.state.agents = [{ id: 'mia', enabled: true }] as typeof store.state.agents
  store.state.rules = [{ type: 'order.query' }] as typeof store.state.rules
  const phase1 = await mount({
    state: store.state,
    generate: fixtureTransport(),
    emit: store.emit,
    commitConfig: store.commitConfig,
    dataDir,
  })
  const original = await runOffline(phase1.base)

  const replayRes = await fetch(phase1.base + '/replay/' + original.reportId, { method: 'POST' })
  const replay = await replayRes.json()
  assert.notEqual(replay.reportId, original.reportId)
  assert.equal(replay.replayOf, original.reportId)
  assert.equal(replay.transport, 'sealed')
  // Outcome lineage remains bound to the original report.
  assert.deepEqual(
    replay.outcomes.map((o: { lineage: { reportId: string; outcomeId: string; inputHash: string } }) => o.lineage),
    original.outcomes.map((o: { lineage: { reportId: string; outcomeId: string; inputHash: string } }) => o.lineage),
  )
  assert.equal(replay.inputHash, original.inputHash)

  // Original report is still the original after the replay persisted.
  const fetchedOriginal = await (await fetch(phase1.base + '/reports/' + original.reportId)).json()
  assert.equal(fetchedOriginal.reportId, original.reportId)
  assert.equal(fetchedOriginal.replayOf, undefined)

  await phase1.close()
  store.close()

  // The replay itself also survives another complete reopen. Replaying it keeps
  // both the immediate parent and the root original without any model call.
  const reopened = openStore(dataDir, false)
  reopened.state.models = seedModels()
  const phase2 = await mount({
    state: reopened.state,
    generate: fixtureTransport(),
    emit: reopened.emit,
    commitConfig: reopened.commitConfig,
    dataDir,
  })
  try {
    const restored = await (await fetch(phase2.base + '/reports/' + replay.reportId)).json()
    assert.equal(restored.replayOf, original.reportId)
    assert.equal(restored.originReportId, original.reportId)
    assert.equal(restored.live, false)
    const nested = await (await fetch(phase2.base + '/replay/' + replay.reportId, { method: 'POST' })).json()
    assert.equal(nested.replayOf, replay.reportId)
    assert.equal(nested.originReportId, original.reportId)
    assert.equal(nested.live, false)
  } finally {
    await phase2.close()
    reopened.close()
  }
})

test('反例 · 损坏 body / 哈希失配 / 不支持版本被拒绝，不静默返回误导报告', async (t: TestContext) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-race-corrupt-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = openStore(dataDir, false)
  store.state.models = seedModels()
  store.state.agents = [{ id: 'mia', enabled: true }] as typeof store.state.agents
  store.state.rules = [{ type: 'order.query' }] as typeof store.state.rules
  const phase1 = await mount({
    state: store.state,
    generate: fixtureTransport(),
    emit: store.emit,
    commitConfig: store.commitConfig,
    dataDir,
  })
  const report = await runOffline(phase1.base)

  // Missing id is a clean 404, distinct from a corrupt or unsupported row.
  const missing = await fetch(phase1.base + '/reports/does-not-exist')
  assert.equal(missing.status, 404)

  await phase1.close()
  store.close()

  const tamper = async (mutate: (db: DatabaseSync) => void) => {
    const db = new DatabaseSync(join(dataDir, 'race.sqlite'))
    try {
      mutate(db)
    } finally {
      db.close()
    }
  }

  // 2) Unparseable body.
  await tamper((db) => db.prepare("UPDATE race_reports SET body='{ broken json' WHERE reportId=?").run(report.reportId))
  const reopenedBad = openStore(dataDir, false)
  const mountBad = await mount({
    state: reopenedBad.state,
    generate: fixtureTransport(),
    emit: reopenedBad.emit,
    commitConfig: reopenedBad.commitConfig,
    dataDir,
  })
  try {
    const corrupt = await fetch(mountBad.base + '/reports/' + report.reportId)
    assert.equal(corrupt.status, 500)
    const corruptBody = await corrupt.json()
    assert.equal(corruptBody.reason, 'unparseable_body')
    const corruptList = await fetch(mountBad.base + '/reports')
    assert.equal(corruptList.status, 500, '历史列表不得静默丢弃损坏行')
    const corruptListBody = await corruptList.json()
    assert.equal(corruptListBody.reason, 'unparseable_body')
    assert.ok(corruptListBody.corruptReports.includes(report.reportId))
  } finally {
    await mountBad.close()
    reopenedBad.close()
  }

  // 3) Integrity mismatch: valid body but wrong stored hash.
  const fresh = openStore(dataDir, false)
  const db = new DatabaseSync(join(dataDir, 'race.sqlite'))
  db.prepare("UPDATE race_reports SET body='{\"ok\":1}', bodyHash=? WHERE reportId=?").run('0'.repeat(64), report.reportId)
  db.close()
  const mountHash = await mount({
    state: fresh.state,
    generate: fixtureTransport(),
    emit: fresh.emit,
    commitConfig: fresh.commitConfig,
    dataDir,
  })
  const hashBad = await fetch(mountHash.base + '/reports/' + report.reportId)
  assert.equal(hashBad.status, 500)
  assert.equal((await hashBad.json()).reason, 'integrity_mismatch')
  await mountHash.close()
  fresh.close()

  // 4) Unsupported schema version.
  const fresh2 = openStore(dataDir, false)
  const db2 = new DatabaseSync(join(dataDir, 'race.sqlite'))
  db2.prepare('UPDATE race_reports SET schemaVersion=999 WHERE reportId=?').run(report.reportId)
  db2.close()
  const mountVer = await mount({
    state: fresh2.state,
    generate: fixtureTransport(),
    emit: fresh2.emit,
    commitConfig: fresh2.commitConfig,
    dataDir,
  })
  const verBad = await fetch(mountVer.base + '/reports/' + report.reportId)
  assert.equal(verBad.status, 500)
  assert.match((await verBad.json()).reason, /unsupported_schema_version/)
  await mountVer.close()
  fresh2.close()
})
