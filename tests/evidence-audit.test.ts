import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { TagReport, TagTrace } from '../evidenceOntology.ts'
import { environment } from './httpFixture.ts'

const route = '/evidence/ontology'
const upload = '/evidence/import'
const first = {
  run: 'A',
  rows: [{ sampleId: 'x', ontologyTags: '私有样本标签', userText: '测试文本勿复制' }],
}
const extra = { run: 'A', rows: [{ sampleId: 'x', responseMs: 0 }] }

async function setup(t: TestContext) {
  const { admin, dir, reopenWorkspace } = await environment(t)
  const db = new DatabaseSync(join(dir, 'evidence.sqlite'))
  await admin.call(upload, first)
  async function query() {
    const {
      runRevision,
      groups: [group],
    }: TagReport = await admin.call(route + '?run=A')
    const {
      run,
      label,
      revision,
      sampleIds: [sampleId],
    } = group
    const data = { run, runRevision, label, revision }
    const trace: TagTrace = await admin.call(
      route + '/trace?' + new URLSearchParams({ ...data, revision: revision ?? 'none', sampleId }),
    )
    return { trace, group, data, sampleId }
  }
  const { data } = await query()
  await admin.call(route, { ...data, action: 'ignore' })
  return { db, admin, query, reopenWorkspace }
}

test('来源和处置轨迹写入失败时，分别回滚数据及其序号、例外及其乐观锁', async (t) => {
  const { db, admin, query } = await setup(t)
  try {
    const initial = await query()
    const clock = () => db.prepare("SELECT seq FROM evidence_origin_clock WHERE run='A'").get()?.seq
    db.exec(`CREATE TRIGGER stop_origin BEFORE UPDATE ON evidence_origins
      BEGIN SELECT RAISE(ABORT,'test-origin'); END;`)
    assert.match((await admin.call(upload, extra, 400)).error, /test-origin/)
    assert.equal(clock(), 1)
    assert.deepEqual(await query(), initial)
    db.exec('DROP TRIGGER stop_origin')
    await admin.call(upload, extra)
    const updated = await query()
    assert.equal(updated.trace.reason, 'changed')
    assert.equal(clock(), 2)
    const change = { ...updated.data, action: 'ignore', sampleId: initial.sampleId }
    db.exec(`CREATE TRIGGER stop_audit BEFORE INSERT ON evidence_tag_audit
      BEGIN SELECT RAISE(ABORT,'test-audit'); END;`)
    assert.match((await admin.call(route, change, 400)).error, /test-audit/)
    assert.deepEqual(await query(), updated)
    db.exec('DROP TRIGGER stop_audit')
    await admin.call(route, change)
    const after = await query()
    assert.equal(after.trace.reason, 'current')
    assert.equal(after.trace.history.length, 2)
    assert.equal(after.group.overrides?.length, 1)
  } finally {
    db.close()
  }
})

test('旧版没有来源记录时不猜测字段来源，迁移后从首次新增开始追踪', async (t) => {
  const { db, query, admin, reopenWorkspace } = await setup(t)
  try {
    const old = await query()
    await admin.call(upload, extra)
    db.exec(`DROP TABLE evidence_origins; DROP TABLE evidence_origin_clock;
      DROP TRIGGER evidence_tag_audit_remove; DROP TABLE evidence_tag_audit;
      ALTER TABLE evidence_ontology DROP COLUMN review_seq;
      ALTER TABLE evidence_ontology_sample DROP COLUMN review_seq;`)
    await reopenWorkspace()
    const initial = await query()
    assert.deepEqual(initial.trace, { reason: 'unknown', origins: [], history: [] })
    assert.deepEqual(initial.group.pendingSampleIds, [old.sampleId])
    await admin.call(route, { ...initial.data, action: 'ignore' })
    const reviewed = await query()
    assert.equal(reviewed.trace.reason, 'current')
    assert.deepEqual(reviewed.trace.origins, [])
    await admin.call(upload, { run: 'A', rows: [{ sampleId: 'x', success: false }] })
    const changed = await query()
    assert.equal(changed.trace.reason, 'changed')
    assert.deepEqual(
      changed.trace.origins.map((o) => [o.fields, o.seq, o.changed]),
      [[['success'], 1, true]],
    )
    assert.equal(changed.trace.history.length, 1)
    await reopenWorkspace()
    assert.deepEqual(await query(), changed)
  } finally {
    db.close()
  }
})

test('租户轨迹滚动保留五千项，清理历史不重置生效范围，移除批次不遗留内容', async (t) => {
  const { db, query, admin } = await setup(t)
  try {
    const entry = db.prepare('SELECT * FROM evidence_tag_audit').get()!
    const counter = () => db.prepare('SELECT count(*) AS n FROM evidence_tag_audit').get()?.n
    assert.ok(entry.actor)
    assert.equal((entry.tag as Uint8Array).length, 32)
    assert.doesNotMatch(JSON.stringify(entry), /私有样本标签|测试文本勿复制/)
    // Fill the tenant budget with other label digests, not synthetic HTTP requests.
    db.exec(`WITH RECURSIVE fill(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM fill WHERE i<4999)
      INSERT INTO evidence_tag_audit(batch,tag,sample,version,revision,seq,actor,author,at,action)
      SELECT batch,randomblob(32),'',version,revision,seq,actor,author,at,'ignore'
      FROM evidence_tag_audit,fill WHERE id=1;`)
    assert.equal(counter(), 5000)
    const before = await query()
    assert.equal(before.trace.history.length, 1)
    await admin.call(route, { ...before.data, action: 'ignore', sampleId: before.sampleId })
    assert.equal(counter(), 5000)
    const updated = await query()
    assert.deepEqual(
      updated.trace.history.map((h) => h.scope),
      ['sample'],
    )
    await admin.call(route, { ...updated.data, action: 'reset', sampleId: before.sampleId })
    await admin.call(upload, extra)
    const after = await query()
    assert.equal(counter(), 5000)
    assert.equal(after.trace.reason, 'changed')
    assert.deepEqual(
      after.trace.origins.map((o) => o.changed),
      [true, false],
    )
    await admin.call('/evidence/remove', { run: 'A', revision: after.data.runRevision })
    assert.equal(counter(), 0)
    for (const table of [
      'evidence_origins',
      'evidence_origin_clock',
      'evidence_ontology',
      'evidence_ontology_sample',
    ])
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 0)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    db.close()
  }
})

test('第 2000 条单独沿用，补录较早的同标签样本不移动复核基线，整组调整回收游标', async (t) => {
  const { db, query, admin, reopenWorkspace } = await setup(t)
  try {
    const label = first.rows[0].ontologyTags
    for (const [start, length] of [
      [1, 999],
      [1000, 1000],
    ]) {
      const rows = Array.from({ length }, (_, i) => ({
        sampleId: 'input-' + (start + i),
        success: false,
        ...(start + i === 1999 && { ontologyTags: label }),
      }))
      await admin.call(upload, { run: 'A', rows })
    }
    const { group, data } = await query()
    const target = group.sampleIds[1]
    assert.deepEqual(group.pendingSampleIds, [target])
    await admin.call(route, { ...data, action: 'accept', sampleId: target })
    const bytes = () => db.prepare('SELECT length(member_seq) AS n FROM evidence_ontology').get()?.n
    assert.equal(bytes(), 8000)
    assert.throws(() => db.exec('UPDATE evidence_ontology SET member_seq=zeroblob(8004)'), /constraint/i)
    await admin.call(upload, {
      run: 'A',
      rows: [
        { sampleId: 'input-1', ontologyTags: label },
        { sampleId: 'input-1999', responseMs: 0 },
      ],
    })
    await reopenWorkspace()
    const updated = await query()
    assert.equal(updated.group.sampleIds[2], target)
    assert.deepEqual(updated.group.pendingSampleIds, updated.group.sampleIds.slice(1))
    const trace: TagTrace = await admin.call(
      route +
        '/trace?' +
        new URLSearchParams({ ...updated.data, revision: updated.group.revision!, sampleId: target }),
    )
    assert.equal(trace.reason, 'changed')
    assert.deepEqual(
      trace.origins.filter((o) => o.changed).map((o) => o.fields),
      [['responseMs']],
    )
    await admin.call(route, { ...updated.data, action: 'ignore' })
    assert.equal(bytes(), null)
    assert.equal((await query()).group.pendingSampleIds, undefined)
  } finally {
    db.close()
  }
})
