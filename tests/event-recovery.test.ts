import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openStore } from '../server/store.ts'

test('重启时隔离损坏的近期事件，不泄露原文、不修改原记录、不中断追踪或重复计费', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-events-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'studio.sqlite')
  const original = openStore(dir, false)
  original.emit('message.received', 's', { messageId: 'm' })
  original.emit('model.completed', 's', { modelId: 'a', model: 'm1', inputTokens: 8, outputTokens: 3 })
  original.save()
  const before = original.tokenUsage()
  const valid = original.state.events.map((event) => event.id)
  const firstTrace = original.state.events.at(-1)!.traceId
  original.close()

  const db = new DatabaseSync(file)
  const time = Date.now()
  const event = { type: 'message.user', time, sessionId: 's', traceId: 'invalid', data: {} }
  const damaged = [
    '{"private":"sensitive-text",',
    'null',
    JSON.stringify({ ...event, data: null }),
    JSON.stringify({ ...event, data: [] }),
    JSON.stringify({ ...event, type: 7 }),
    JSON.stringify({ ...event, time: 'yesterday' }),
  ]
  const insert = db.prepare('INSERT INTO events VALUES(?,?,?)')
  damaged.forEach((body, i) => insert.run('bad-' + i, time, body))
  db.close()

  const warn = t.mock.method(console, 'warn', () => {})
  const reopened = openStore(dir, false)
  try {
    assert.equal(warn.mock.callCount(), 1)
    assert.match(warn.mock.calls[0].arguments.join(' '), /6/)
    assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /sensitive-text|invalid|bad-/)
    assert.deepEqual(
      reopened.state.events.map((event) => event.id),
      valid,
    )
    assert.deepEqual(reopened.tokenUsage(), before)
    reopened.emit('model.completed', 's', { modelId: 'a', model: 'm1', inputTokens: 1, outputTokens: 2 })
    reopened.save()
    assert.equal(reopened.state.events.at(-1)!.traceId, firstTrace)
    assert.equal(reopened.tokenUsage().rows[0].input, 9)
  } finally {
    reopened.close()
  }
  const audit = new DatabaseSync(file, { readOnly: true })
  try {
    const rows = audit.prepare("SELECT body FROM events WHERE id LIKE 'bad-%' ORDER BY id").all()
    assert.deepEqual(
      rows.map((r) => r.body),
      damaged,
    )
  } finally {
    audit.close()
  }
})
