import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { EvidenceRun } from '../evidence.ts'
import { assemble } from '../server/evidenceLink.ts'
import { evidenceOrigins } from '../server/evidenceOrigins.ts'

type Fragments = Parameters<typeof assemble>[2]
function fixture(t: TestContext, legacy?: EvidenceRun) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE evidence(name TEXT PRIMARY KEY, doc TEXT NOT NULL) STRICT')
  const put = db.prepare('INSERT INTO evidence VALUES(?,?) ON CONFLICT(name) DO UPDATE SET doc=excluded.doc')
  if (legacy) put.run(legacy.run, JSON.stringify(legacy))
  const lookup = db.prepare('SELECT doc FROM evidence WHERE name=?')
  const origins = evidenceOrigins(db)
  function save(rows: Fragments, source: string, at = 100, run = 'A') {
    const doc = lookup.get(run)
    const prior: EvidenceRun | undefined = doc && JSON.parse(String(doc.doc))
    const { errors, next, touched } = assemble(prior, run, rows, source)
    assert.deepEqual(errors, [])
    if (touched.size) next.at = at
    db.exec('BEGIN IMMEDIATE')
    try {
      put.run(run, JSON.stringify(next))
      origins.append(prior, next, touched, source)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return next
  }
  return { db, save, ...origins }
}

test('同一导入按样本合并，只记录新增字段名、零基标签位置和来源，不复制原文', (t) => {
  const { db, save, read, clock } = fixture(t)
  const sampleId = 'private-id'
  const first = save(
    [
      {
        data: {
          sampleId,
          ontologyTags: 'private-tag|VIP',
          userText: 'private-text',
          success: false,
          reply: undefined,
        },
      },
      { data: { sampleId, ontologyTags: 'vip|private-next', responseMs: 0, custom: { score: 0 } } },
    ],
    'rows',
  )
  const id = first.samples[0].id
  assert.deepEqual(read('A', sampleId), [])
  save(
    [{ data: { sampleId, ontologyTags: 'ＶＩＰ|private-tag', success: false, custom: { score: 0 } } }],
    'sdk',
  )
  assert.equal(clock('A'), 1)
  save(
    [
      {
        data: {
          sampleId,
          ontologyTags: 'private-new|VIP|private-more',
          custom: { score: 0, 'p.95': 0 },
          interrupted: false,
        },
      },
    ],
    'sdk',
  )
  save(
    [
      {
        data: { sampleId },
        fileHash: 'private-hash',
        voice: {
          durationMs: 912345,
          rmsDbfs: -20,
          peakDbfs: -2,
          clippingPct: 0,
          silencePct: 0,
          segments: 1,
          channels: 'mixed',
        },
      },
    ],
    'audio',
    80,
  )
  save([{ data: { sampleId, reply: 'private-reply' }, local: 'private-turn' }], 'studio', 80)
  assert.deepEqual(read('A', id), [
    {
      seq: 1,
      source: 'rows',
      at: 100,
      created: true,
      fields: ['sampleId', 'ontologyTags', 'userText', 'success', 'responseMs', 'custom.score'],
      tags: [0, 1, 2],
    },
    { seq: 2, source: 'sdk', at: 100, fields: ['ontologyTags', 'interrupted', 'custom.p.95'], tags: [3, 4] },
    { seq: 3, source: 'audio', at: 80, fields: ['voice'] },
    { seq: 4, source: 'studio', at: 80, fields: ['reply', 'local'] },
  ])
  assert.equal(clock('A'), 4)
  const stored = db.prepare('SELECT * FROM evidence_origins').all()
  assert.equal(stored.length, 1)
  assert.doesNotMatch(String(stored[0].entries), /private-|912345|fileHash/)
})

test('旧批次来源未知，后补标签不回填创建记录，序号只随真正有变化的导入推进', (t) => {
  const old = assemble(
    undefined,
    'A',
    [
      { data: { sampleId: 'x', ontologyTags: '甲|乙', custom: { prior: 0 } } },
      { data: { sampleId: 'y', reply: '旧回复' } },
    ],
    'csv',
  ).next
  const [x, y] = old.samples
  const { db, clock, read, save } = fixture(t, old)
  assert.equal(clock('A'), 0)
  assert.deepEqual(read('A', x.id), [])
  save([{ data: { sampleId: 'x', ontologyTags: '乙|甲', custom: { prior: 0 } } }], 'json')
  assert.equal(clock('A'), 0)
  save([{ data: { sampleId: 'x', ontologyTags: '丙|甲', custom: { prior: 0, later: 1 } } }], 'probe')
  assert.deepEqual(read('A', y.id), [])
  const newest = save([{ data: { sampleId: 'new', reply: '新回复' } }], 'api')
  save([{ data: { sampleId: 'x', responseMs: 0 } }], 'probe')
  const restored = evidenceOrigins(db)
  assert.equal(restored.clock('A'), 3)
  assert.deepEqual(restored.read('A', x.id), [
    { seq: 1, at: 100, source: 'probe', fields: ['ontologyTags', 'custom.later'], tags: [2] },
    { seq: 3, at: 100, source: 'probe', fields: ['responseMs'] },
  ])
  assert.deepEqual(restored.read('A', newest.samples[2].id), [
    { seq: 2, created: true, at: 100, source: 'api', fields: ['sampleId', 'reply'] },
  ])
})

test('追加故障时文档和时钟一同回滚，可重试；删除与同名重建不串批次', (t) => {
  const { db, save, clock, read } = fixture(t)
  const initial = [{ data: { sampleId: 'x', userText: '相同编号' } }]
  const a = save(initial, 'rows').samples[0].id
  const b = save(initial, 'api', 100, 'B').samples[0].id
  const old = read('A', a)
  db.exec(`CREATE TRIGGER fail_write BEFORE UPDATE ON evidence_origins
    BEGIN SELECT RAISE(ABORT,'fixture failure'); END;`)
  const more = [{ data: { sampleId: 'x', transcript: '后补' } }]
  assert.throws(() => save(more, 'sdk'), /fixture failure/)
  assert.equal(clock('A'), 1)
  assert.deepEqual(read('A', a), old)
  db.exec('DROP TRIGGER fail_write')
  save(more, 'sdk')
  assert.equal(clock('A'), 2)
  assert.deepEqual(read('A', a).at(-1), { seq: 2, source: 'sdk', at: 100, fields: ['transcript'] })
  db.exec("DELETE FROM evidence WHERE name='A'")
  assert.equal(clock('A'), 0)
  assert.deepEqual(read('A', a), [])
  assert.equal(clock('B'), 1)
  assert.equal(read('B', b)[0].source, 'api')
  assert.deepEqual(read('A', b), [])
  const replacement = save(initial, 'json').samples[0].id
  assert.equal(read('A', replacement)[0].seq, 1)
  assert.deepEqual(read('A', a), [])
})

test('满批 2000 条 × 12 个标签 × 32 个自定义字段，半批追加不复制样本', (t) => {
  const { db, save, clock, read } = fixture(t)
  const tags = Array.from({ length: 12 }, (_, i) => i)
  const metrics = Array.from({ length: 32 }, (_, i) => ['metric' + i, i] as const)
  const custom = Object.fromEntries(metrics)
  const rows = Array.from({ length: 2000 }, (_, i) => ({
    data: { sampleId: 's' + i, ontologyTags: tags.map((n) => '标签' + n).join('|'), custom },
  }))
  save(rows.slice(0, 1000), 'jsonl')
  save(rows.slice(1000), 'csv')
  const more = rows.flatMap(({ data }, i) =>
    i % 2 ? [] : [{ data: { sampleId: data.sampleId, success: false } }],
  )
  const run = save(more, 'sidecar')
  assert.equal(clock('A'), 3)
  const stats = db
    .prepare('SELECT count(*) n, sum(json_array_length(entries)) total FROM evidence_origins')
    .get()
  assert.equal(stats?.n, 2000)
  assert.equal(stats?.total, 3000)
  for (const i of [0, 1, 998, 999, 1000, 1001, 1998, 1999]) {
    const entries = read('A', run.samples[i].id)
    assert.deepEqual(entries[0], {
      seq: i < 1000 ? 1 : 2,
      source: i < 1000 ? 'jsonl' : 'csv',
      at: 100,
      created: true,
      tags,
      fields: ['sampleId', 'ontologyTags', ...metrics.map(([name]) => 'custom.' + name)],
    })
    assert.deepEqual(
      entries.slice(1),
      i % 2 ? [] : [{ seq: 3, source: 'sidecar', at: 100, fields: ['success'] }],
    )
  }
})

test('边界长度的来源可用，超限、控制字符与异常日志不能挤掉已知记录', (t) => {
  const { db, save, read, clock } = fixture(t)
  const source = '自'.repeat(64)
  const { id } = save([{ data: { sampleId: 'x', success: false } }], source).samples[0]
  for (const invalid of ['', source + '长', 'csv\napi']) {
    assert.throws(() => save([{ data: { sampleId: 'x', responseMs: 0 } }], invalid), /来源/)
  }
  for (const bad of ['[]', JSON.stringify(Array(100).fill([])), JSON.stringify(['x'.repeat(32768)])]) {
    assert.throws(() => db.prepare('UPDATE evidence_origins SET entries=?').run(bad), /CHECK/)
  }
  assert.equal(clock('A'), 1)
  assert.deepEqual(read('A', id), [
    { seq: 1, source, created: true, at: 100, fields: ['sampleId', 'success'] },
  ])
})
