import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadLeaderboardMatrix, primaryModelCount } from '../../server/tau2/leaderboardMatrix.ts'

test('primary matrix = 8 current Standard submissions / 7 distinct models', () => {
  const matrix = loadLeaderboardMatrix()
  assert.equal(matrix.primary.length, 8)
  assert.equal(primaryModelCount(matrix), 7)
  for (const entry of matrix.primary) {
    assert.equal(entry.group, 'current')
    assert.equal(entry.submissionType, 'standard')
  }
})

test('known API IDs are preserved; unlisted entries keep null (no guessed id)', () => {
  const matrix = loadLeaderboardMatrix()
  const byId = Object.fromEntries(matrix.primary.map((e) => [e.dirId, e]))

  assert.equal(byId['claude-sonnet-4-5_sierra_2026-02-26'].apiModel, 'claude-sonnet-4-5-20250929')
  assert.equal(byId['gemini-3-flash_sierra_2026-03-02'].apiModel, 'vertex_ai/gemini-3-flash-preview')
  assert.equal(byId['gemini-3-pro_sierra_2026-03-02'].apiModel, 'vertex_ai/gemini-3-pro-preview')

  for (const entry of matrix.primary) {
    if (!entry.apiModel) {
      assert.equal(entry.adapter.modelIdStatus, 'needs-user-id')
      assert.equal(entry.adapter.knownApiModel, null)
    } else {
      assert.equal(entry.adapter.modelIdStatus, 'known')
    }
  }
})

test('every primary entry uses the published gpt-5.2 user simulator', () => {
  const matrix = loadLeaderboardMatrix()
  for (const entry of matrix.primary) {
    assert.equal(entry.adapter.simulator, 'gpt-5.2')
    assert.equal(entry.lineage.userSimulator, 'gpt-5.2')
  }
})

test('official reference scores stay separate from ServiceCat adapter state', () => {
  const matrix = loadLeaderboardMatrix()
  for (const entry of matrix.primary) {
    // Official reference: at least one domain carries a pass rank.
    const hasRank = Object.values(entry.domains).some((d) =>
      d && [d.pass_1, d.pass_2, d.pass_3, d.pass_4].some((v) => typeof v === 'number'),
    )
    assert.ok(hasRank, `${entry.dirId} should carry an official reference rank`)
    assert.ok(entry.overall, `${entry.dirId} should carry an official overall block`)

    // ServiceCat side: never records a real connection or a local score.
    assert.equal(entry.adapter.realConnected, false)
    assert.equal(typeof entry.adapter.localContract, 'string')
    assert.equal('localScore' in entry.adapter, false)
  }
})

test('family/protocol mapping rides existing local contracts for Anthropic/OpenAI', () => {
  const matrix = loadLeaderboardMatrix()
  const byId = Object.fromEntries(matrix.primary.map((e) => [e.dirId, e]))

  const opus = byId['claude-opus-4-5_sierra_2026-02-26'].adapter
  assert.equal(opus.family, 'anthropic')
  assert.equal(opus.protocol, 'anthropic-messages')
  assert.equal(opus.localContract, 'pass')

  const gpt = byId['gpt-5-2_sierra_2026-02-26'].adapter
  assert.equal(gpt.family, 'openai')
  assert.equal(gpt.protocol, 'openai-chat')
  assert.equal(gpt.localContract, 'pass')

  const flash = byId['gemini-3-flash_sierra_2026-03-02'].adapter
  const pro = byId['gemini-3-pro_sierra_2026-03-02'].adapter
  for (const vertex of [flash, pro]) {
    assert.equal(vertex.family, 'vertex')
    assert.equal(vertex.protocol, 'vertex-native')
    assert.equal(vertex.localContract, 'pass')
    assert.equal(vertex.realConnected, false)
  }

  // Zhipu / Qwen still ride the OpenAI-compatible body, which has a loopback
  // contract; real credentials stay unverified until a real probe succeeds.
  for (const id of ['glm-5-think_sierra_2026-03-02', 'qwen3.5-397b-a17b-think_sierra_2026-03-02']) {
    assert.equal(byId[id].adapter.localContract, 'pass')
  }
})

test('legacy/custom/banking-only entries are carried in scan/excluded, not promoted to primary', () => {
  const matrix = loadLeaderboardMatrix()
  const primaryIds = new Set(matrix.primary.map((e) => e.dirId))
  for (const entry of matrix.scanEntries) {
    assert.ok(!primaryIds.has(entry.dirId) || entry.group === 'current')
  }
  assert.ok(matrix.excluded.length > 0)
  const excludedIds = new Set(matrix.excluded.map((e) => e.dirId))
  for (const entry of matrix.primary) {
    assert.ok(!excludedIds.has(entry.dirId))
  }
})
