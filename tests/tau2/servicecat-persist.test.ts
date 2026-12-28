import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { rmSync } from 'node:fs'
import { openServiceCat, type ServiceCatHandle } from '../../server/tau2/servicecat.ts'

let first: ServiceCatHandle | null = null
let second: ServiceCatHandle | null = null

after(async () => {
  await second?.close()
  await first?.close()
  if (first) rmSync(first.dataDir, { recursive: true, force: true })
})

test('persistence: close first app -> reopen same dataDir -> evaluation/badcase/sourceLink retained and comparable', async () => {
  // Boot A on a fresh isolated workspace, keep the directory for reopen.
  first = await openServiceCat({ keepDataDir: true })
  const agentId = first.agents().find((a) => a.enabled)?.id!

  const session = await first.createSession(agentId, 'chat')
  const sent = await first.sendMessage(session.id, '转人工客服')
  await first.refresh()

  const collect = await first.collectEvaluation({
    agentId,
    source: { kind: 'turn', sessionId: session.id },
    rows: [{ id: sent.id, text: '转人工客服', expected: 'human.transfer' }],
  })
  assert.ok(collect.ids.length >= 1, 'first boot must persist an evaluation')

  const before = first
    .evaluations()
    .find((e) => e.origin?.kind === 'turn' && e.origin.messageId === sent.id)
  assert.ok(before, 'evaluation must exist on first boot')
  const evalId = before.id
  const origin = before.origin
  assert.equal(origin?.kind, 'turn')

  // Close the first app (workspace directory retained on disk).
  await first.close()

  // Reopen the SAME workspace directory with the SAME admin password.
  second = await openServiceCat({
    dataDir: first.dataDir,
    password: first.adminPassword,
    keepDataDir: true,
  })
  await second.refresh()

  // The evaluation / badcase record survived the restart.
  const reopened = second.evaluations().find((e) => e.id === evalId)
  assert.ok(reopened, 'evaluation must still be present after reopening the same dataDir')
  assert.equal(reopened.origin?.kind, 'turn')
  if (reopened.origin?.kind === 'turn') {
    assert.equal(reopened.origin.messageId, sent.id)
    assert.equal(reopened.origin.sessionId, session.id)
  }
  // Source link is still anchored to the original turn.
  assert.deepEqual(reopened.origin, origin)

  // The saved regression suite can still be re-run through the real compare pipeline.
  const rows = await second.compare()
  const replay = rows.find((r) => r.messageId === sent.id && r.sessionId === session.id)
  assert.ok(replay, 'replayed row must still be comparable after reopen')
  assert.equal(replay.source, 'evaluation')
  assert.equal(replay.expected, 'human.transfer')
  assert.equal(replay.live.actual, 'human.transfer')
  assert.equal(replay.live.passed, true)
})
