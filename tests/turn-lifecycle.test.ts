import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Session } from '../shared.ts'
import { createRuntime } from '../server/runtime.ts'
import { openStore } from '../server/store.ts'

const query = '查订单 SC20260519'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'turn-lifecycle-'))
  const store = openStore(dir, false)
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  const session: Session = {
    id: 'turn',
    agentId: 'mia',
    name: '语音',
    channel: 'phone',
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
    intents: [],
    messages: [],
  }
  store.startSession(session)
  const runtime = createRuntime({
    ...store,
    generate: async () => assert.fail('本地回复不会调用模型'),
    decrypt: () => assert.fail('本地回复不应读取凭据'),
  })
  t.after(() => {
    runtime.close()
    db.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const row = db.prepare('SELECT body FROM sessions WHERE id=?')
  const persisted = (): Session => JSON.parse(String(row.get(session.id)!.body))
  return { runtime, session, persisted, db, state: store.state }
}

for (const action of ['清空临时转写', '打断', '附和'] as const) {
  test(action + '撤回事件写入失败后，原假设及其预取结果应一起恢复', async (t) => {
    const { runtime, session, db, state, persisted } = fixture(t)
    const draft = runtime.partial(session.id, query)!
    const before = persisted()
    db.exec(`CREATE TRIGGER reject_withdrawal BEFORE INSERT ON events
      WHEN json_extract(NEW.body,'$.type')='intent.withdrawn'
      BEGIN SELECT RAISE(ABORT,'reject_withdrawal'); END`)
    try {
      if (action === '清空临时转写') assert.throws(() => runtime.partial(session.id, ''), /reject_withdrawal/)
      if (action === '打断') assert.throws(() => runtime.interrupt(session.id), /reject_withdrawal/)
      if (action === '附和') await assert.rejects(runtime.send(session.id, '嗯'), /reject_withdrawal/)
    } finally {
      db.exec('DROP TRIGGER reject_withdrawal')
    }
    assert.deepEqual(persisted(), before)
    assert.equal(session.intents.at(-1), draft)
    assert.equal(draft.status, 'provisional')
    assert.equal(draft.preloads?.calls[0].outcome, 'prepared')
    assert.equal(state.tasks.length, 0)
    await runtime.send(session.id, query)
    const stats = persisted().messages[0].caseInfo!.dispatch!
    assert.equal(stats.partial, 1)
    assert.equal(state.tasks.length, 1)
    assert.deepEqual(
      stats.calls?.map((c) => [c.phase, c.outcome]),
      [
        ['partial', 'reused'],
        ['direct', 'dispatched'],
      ],
    )
  })
}

for (const ticks of [1, 2]) {
  test('工具完成后第 ' + ticks + ' 个微任务打断，派发快照与数据库保持一致', async (t) => {
    const { runtime, session, persisted, state } = fixture(t)
    runtime.partial(session.id, query)
    const sending = runtime.send(session.id, query)
    // First the queue dispatches the local tool, then the turn resumes.
    // Neither side of this boundary may lose the committed dispatch trace.
    for (let i = 0; i < ticks; i++) await Promise.resolve()
    assert.equal(state.tasks[0].status, 'completed')
    runtime.interrupt(session.id)
    await sending
    const stored = persisted().messages[0].caseInfo!
    assert.deepEqual(stored, session.messages[0].caseInfo)
    assert.equal(stored.dispatch?.direct, 1)
    assert.equal(stored.dispatch?.partial, 1)
    assert.deepEqual(
      stored.dispatch?.calls?.map((c) => c.outcome),
      ['reused', 'dispatched'],
    )
    assert.equal(!!stored.interrupted, ticks === 1)
  })
}

test('无工具的补槽轮在返回控制权之前完成并保存回复', async (t) => {
  const { runtime, session, persisted, state } = fixture(t)
  const sending = runtime.send(session.id, '查订单')
  const saved = persisted()
  await sending
  assert.equal(saved.pendingReply, undefined)
  assert.equal(state.tasks.length, 0)
  assert.equal(saved.messages.at(-1)?.role, 'assistant')
  assert.equal(saved.intents.at(-1)?.status, 'missing')
})

test('撤回落盘失败不会在分支记录里留下未提交的上下文关闭事实', async (t) => {
  const { runtime, session, db, persisted } = fixture(t)
  await runtime.send(session.id, '取消订单')
  db.exec(`CREATE TRIGGER reject_stop BEFORE INSERT ON events
    WHEN json_extract(NEW.body,'$.type')='intent.stopped'
    BEGIN SELECT RAISE(ABORT,'reject_stop'); END`)
  await assert.rejects(runtime.send(session.id, '停止'), /reject_stop/)
  const checkpoint = persisted()
  assert.equal(checkpoint.intents[0].status, 'missing')
  assert.ok(!checkpoint.intents[0].contextClosed)
  const last = checkpoint.messages.findLast((m) => m.role === 'user')!
  assert.ok(last.intentChange?.policyVersion)
  assert.equal(last.intentChange.boundary, undefined)
  assert.deepEqual(last.intentChange, session.messages.findLast((m) => m.role === 'user')!.intentChange)
})
