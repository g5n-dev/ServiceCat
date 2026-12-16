import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { environment } from './httpFixture.ts'
import { effectiveTag, type TagReport, type TagGroup } from '../evidenceOntology.ts'
import type { EvidencePreview } from '../evidence.ts'
import type { Ontology } from '../ontology.ts'
import { installScopes } from '../server/evidenceScope.ts'

const route = '/evidence/ontology'
const save = '/evidence/import'
const preview = '/evidence/preview'
type Client = Awaited<ReturnType<typeof environment>>['admin']
const read = (admin: Client): Promise<TagReport> => admin.call(route + '?run=A')
const data = {
  run: 'A',
  rows: [
    { sampleId: 'one', userText: '咨询蓝牙耳机', ontologyTags: '耳机|蓝牙' },
    { sampleId: 'two', ontologyTags: '耳机' },
  ],
}

async function setup(admin: Client) {
  const graph: Ontology = await admin.call('/knowledge/ontology/nodes', { type: 'product', name: '耳机' })
  const node = graph.nodes.find((n) => n.name === '耳机' && n.type === 'product')!
  await admin.call(save, data)
  const initial = await read(admin)
  const [first, second] = initial.groups[0].sampleIds
  const base = { run: 'A', runRevision: initial.runRevision, label: '耳机' }
  const confirm = {
    ...base,
    action: 'confirm',
    nodeId: node.id,
    nodeRevision: initial.nodes.find((n) => n.id === node.id)!.revision,
  }
  const original: TagGroup = await admin.call(route, { ...confirm, revision: null })
  const override: TagGroup = await admin.call(route, {
    ...base,
    action: 'ignore',
    sampleId: second,
    revision: original.revision,
  })
  const bluetooth: TagGroup = await admin.call(route, {
    ...base,
    label: '蓝牙',
    revision: null,
    action: 'ignore',
  })
  return { first, second, confirm, override, bluetooth, node }
}

test('旧版默认与例外只从同版本样本回填，过期旧决定不复活，摘要不随增量无限追加', async (t) => {
  const { admin, dir, reopenWorkspace } = await environment(t)
  const { first, second, override, confirm } = await setup(admin)
  const db = new DatabaseSync(join(dir, 'evidence.sqlite'))
  try {
    db.exec(
      'ALTER TABLE evidence_ontology DROP COLUMN scope; ALTER TABLE evidence_ontology_sample DROP COLUMN scope;',
    )
    db.prepare("UPDATE evidence_ontology SET version=? WHERE label_key='蓝牙'").run(randomUUID())
    await reopenWorkspace()
    const upgraded = await read(admin)
    assert.deepEqual(upgraded.groups[0], override)
    assert.equal(upgraded.groups[1].status, 'stale')
    const bytes = () =>
      db.prepare(`SELECT length(scope) AS n FROM evidence_ontology WHERE label_key='耳机'`).get()?.n
    assert.equal(bytes(), 64)
    assert.equal(db.prepare('SELECT length(scope) n FROM evidence_ontology_sample').get()?.n, 32)
    assert.equal(db.prepare("SELECT scope FROM evidence_ontology WHERE label_key='蓝牙'").get()?.scope, null)
    assert.throws(() => db.exec('UPDATE evidence_ontology SET scope=zeroblob(64032)'), /constraint/i)
    assert.throws(() => db.exec('UPDATE evidence_ontology SET scope=zeroblob(33)'), /constraint/i)
    assert.throws(() => db.exec('UPDATE evidence_ontology_sample SET scope=zeroblob(64)'), /constraint/i)
    for (let i = 0; i < 4; i++)
      await admin.call(save, { run: 'A', rows: [{ sampleId: 'extra' + i, ontologyTags: '耳机' }] })
    const latest = await read(admin)
    const g = latest.groups[0]
    assert.equal(g.pendingSampleIds?.length, 4)
    assert.equal(effectiveTag(g, first).status, 'confirmed')
    assert.equal(effectiveTag(g, second).status, 'ignored')
    assert.equal(latest.groups[1].status, 'stale')
    assert.equal(bytes(), 64)
    const updated: TagGroup = await admin.call(route, {
      ...confirm,
      runRevision: latest.runRevision,
      revision: g.revision,
    })
    assert.equal(updated.pendingSampleIds, undefined)
    assert.equal(bytes(), 192)
    const retried: TagGroup = await admin.call(route, {
      ...confirm,
      runRevision: latest.runRevision,
      revision: updated.revision,
    })
    assert.equal(bytes(), 192)
    assert.deepEqual(retried.overrides, override.overrides)
    await reopenWorkspace()
    assert.deepEqual((await read(admin)).groups[0], retried)
  } finally {
    db.close()
  }
})

test('旧库迁移若中途失败须整笔回滚，下次可重试', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE evidence(name TEXT PRIMARY KEY,doc TEXT);
      CREATE TABLE evidence_ontology(run TEXT,label_key TEXT,batch TEXT,version TEXT,action TEXT);
      CREATE TABLE evidence_ontology_sample(run TEXT,label_key TEXT,batch TEXT,version TEXT,sample TEXT);
      INSERT INTO evidence VALUES('x','{"run":"x","id":"b","revision":"r","samples":[{"id":"s","data":{"ontologyTags":"名"}}]}');
      INSERT INTO evidence_ontology VALUES('x','名','b','r','ignore');
      CREATE TRIGGER block BEFORE UPDATE ON evidence_ontology BEGIN SELECT RAISE(ABORT,'fixture failure'); END;`)
    assert.throws(() => installScopes(db), /fixture failure/)
    for (const table of ['evidence_ontology', 'evidence_ontology_sample'])
      assert.ok(
        !db
          .prepare('PRAGMA table_info(' + table + ')')
          .all()
          .some((c) => c.name === 'scope'),
      )
    db.exec('DROP TRIGGER block')
    installScopes(db)
    assert.equal(db.prepare('SELECT length(scope) n FROM evidence_ontology').get()?.n, 32)
  } finally {
    db.close()
  }
})

test('预览按样本去重，识别例外与多标签，拦截改动后的输入、实体、批次和同名重建', async (t) => {
  const { admin } = await environment(t)
  const { node } = await setup(admin)
  const packet = {
    run: 'A',
    rows: [
      { sampleId: 'one', success: true },
      { sampleId: 'one', responseMs: 0 },
      { sampleId: 'two', success: false },
      { sampleId: 'three', ontologyTags: '耳机|蓝牙' },
    ],
  }
  const info: EvidencePreview = await admin.call(preview, packet)
  assert.deepEqual(info.reviewImpact, { samples: 3, labels: 2, overrides: 1 })
  assert.match(info.previewRevision!, /^[a-f0-9]{64}$/)
  const versioned = { ...packet, previewRevision: info.previewRevision }
  await admin.call(save, { ...versioned, rows: packet.rows.slice(1) }, 409)
  const unchanged: EvidencePreview = await admin.call(preview, data)
  assert.equal(unchanged.reviewImpact, undefined)
  const before = await read(admin)
  await admin.call(
    '/knowledge/ontology/nodes/' + node.id,
    { name: '头戴耳机', type: 'product', revision: node.revision },
    200,
    'PUT',
  )
  await admin.call(save, versioned, 409)
  assert.equal((await read(admin)).runRevision, before.runRevision)
  const fresh: EvidencePreview = await admin.call(preview, packet)
  assert.deepEqual(fresh.reviewImpact, { samples: 3, labels: 2, overrides: 1 })
  await admin.call(save, { run: 'A', rows: [{ sampleId: 'new', responseMs: 2 }] })
  await admin.call(save, { ...packet, previewRevision: fresh.previewRevision }, 409)
  const next: EvidencePreview = await admin.call(preview, packet)
  const current = await read(admin)
  await admin.call('/evidence/remove', { run: 'A', revision: current.runRevision })
  await admin.call(save, data)
  await admin.call(save, { ...packet, previewRevision: next.previewRevision }, 409)
  const last: EvidencePreview = await admin.call(preview, packet)
  assert.equal(last.reviewImpact, undefined)
  await admin.call(save, { ...packet, previewRevision: last.previewRevision })
})

test('其他标签处置不阻断本次导入，已待审的样本重复补齐不重复统计，原始写入接口不接收预览版本', async (t) => {
  const { admin } = await environment(t)
  const { bluetooth } = await setup(admin)
  const payload = { run: 'A', rows: [{ sampleId: 'two', responseMs: 500 }] }
  const p: EvidencePreview = await admin.call(preview, payload)
  assert.deepEqual(p.reviewImpact, { samples: 1, labels: 1, overrides: 1 })
  const r = await read(admin)
  await admin.call(route, {
    run: 'A',
    label: '蓝牙',
    action: 'reset',
    revision: bluetooth.revision,
    runRevision: r.runRevision,
  })
  const input = { ...payload, previewRevision: p.previewRevision }
  const { url } = await admin.call('/evidence')
  const { key } = await admin.call('/evidence/key', { action: 'rotate' })
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/api\/evidence$/)
  const response = await fetch(url + '/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify({ ...input, version: 1 }),
  })
  assert.equal(response.status, 400)
  assert.doesNotMatch(await response.text(), /previewRevision|reviewImpact|overrides/)
  await admin.call(save, input)
  const later = await admin.call(preview, { run: 'A', rows: [{ sampleId: 'two', success: true }] })
  assert.equal(later.reviewImpact, undefined)
})
