import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import {
  effectiveTag,
  hydrateTagReport,
  sourceTurn,
  type ReviewedTags,
  type LinkedRuns,
  type TagGroup,
  type TagReport,
} from '../evidenceOntology.ts'
import type { Ontology } from '../ontology.ts'
import type { State } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const route = '/evidence/ontology'
const nodes = '/knowledge/ontology/nodes'
const get = (c: Client, query = 'run=A'): Promise<TagReport> => c.call(route + '?' + query)
const links = (id: string) => route + '/links?nodeId=' + id
const query = (c: Client, id: string): Promise<LinkedRuns['runs']> =>
  c.call(links(id)).then(({ runs }) => runs)
const add = (c: Client, run = 'A', sampleId = 's1') =>
  c.call('/evidence/import', { run, rows: [{ sampleId, ontologyTags: '音箱', responseMs: 400 }] })
async function createNode(c: Client, name = '音箱', type = 'product') {
  const g: Ontology = await c.call(nodes, { type, name })
  const n = g.nodes.find((n) => n.type === type && n.name === name)
  assert.ok(n?.revision)
  return n
}
function find(r: TagReport, label = '音箱', run = 'A') {
  const all = r.groups.filter((g) => g.run === run && g.label === label)
  assert.equal(all.length, 1, run + ' · ' + label)
  return all[0]
}
function body(
  group: TagGroup,
  report: TagReport,
  action: 'confirm' | 'ignore' | 'reset',
  nodeId?: string,
  runRevision = report.runRevision,
) {
  const { run, label, revision } = group
  const nodeRevision = report.nodes.find((n) => n.id === nodeId)?.revision ?? '0'.repeat(64)
  return { run, runRevision, label, revision, action, ...(nodeId && { nodeId, nodeRevision }) }
}

test('按批次归一标签并保留样本引用，重名候选须人工选择，反查仅统计已确认样本且同一轮去重', async (t) => {
  const { admin, account, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const product = await createNode(admin)
  const concept = await createNode(admin, '音箱', 'concept')
  const support = await createNode(admin, 'Audio Care', 'policy')
  const { report: a }: { report: EvidenceReport } = await operator.call('/evidence/import', {
    run: 'A',
    rows: [
      {
        sampleId: '1',
        ontologyTags: ['音箱', ' ＡＵＤＩＯ　Care ', '音箱'],
        userText: '不应进入标签索引的原话',
      },
      { sampleId: '2', ontologyTags: ' 音箱 | audio   care |旧称', success: true },
      { sampleId: '3', ontologyTags: '旧称', success: false },
      { sampleId: '4', success: true },
    ],
  })
  const { report: b }: { report: EvidenceReport } = await admin.call('/evidence/import', {
    run: 'B',
    content: 'sampleId,ontologyTags,responseMs\n1,音箱,200',
  })
  const both = 'run=A&other=B'
  const r = await get(operator, both)
  assert.equal(r.runRevision, a.run.revision)
  assert.equal(r.otherRevision, b.run.revision)
  assert.equal(r.truncated, false)
  assert.equal(r.groups.length, 4)
  assert.doesNotMatch(JSON.stringify(r), /不应进入标签索引的原话/)
  const first = find(r),
    second = find(r, '音箱', 'B')
  assert.equal(first.status, 'ambiguous')
  assert.deepEqual([...first.candidates].sort(), [product.id, concept.id].sort())
  assert.deepEqual(
    [...first.sampleIds].sort(),
    a.a
      .slice(0, 2)
      .map((s) => s.id)
      .sort(),
  )
  assert.deepEqual(second.sampleIds, [b.a[0].id])
  const normalized = r.groups.find((g) => g.status === 'suggested')
  assert.deepEqual(normalized?.candidates, [support.id])
  assert.deepEqual(normalized?.sampleIds, first.sampleIds)
  assert.equal(find(r, '旧称').status, 'unmatched')
  assert.deepEqual(await query(operator, support.id), [])
  assert.deepEqual(await query(operator, product.id), [])
  const chosen: TagGroup = await operator.call(route, body(first, r, 'confirm', product.id))
  assert.equal(chosen.status, 'confirmed')
  assert.equal(chosen.nodeId, product.id)
  assert.ok(chosen.at && chosen.revision && chosen.by === 'operator')
  await admin.call(route, body(find(r, '旧称'), r, 'confirm', product.id))
  assert.deepEqual(find(await get(admin, both), '音箱', 'B'), second)
  await operator.call(route, body(second, r, 'confirm', product.id, b.run.revision))
  const hits = await query(operator, product.id)
  assert.equal(hits.length, 2)
  const hit = hits.find((h) => h.run === 'A')
  assert.ok(hit)
  assert.equal(hit.count, 3)
  assert.equal(hit.revision, r.runRevision)
  assert.deepEqual([...hit.labels].sort(), ['旧称', '音箱'].sort())
  assert.deepEqual(
    hits.find((h) => h.run === 'B'),
    { run: 'B', count: 1, labels: ['音箱'], revision: r.otherRevision },
  )
  assert.deepEqual(await query(admin, concept.id), [])
  await reopenWorkspace()
  assert.deepEqual(find(await get(operator)), chosen)
  assert.deepEqual(await query(admin, product.id), hits)
})

test('知识图谱被截断时单个可见候选也保留歧义，不能直接认定为唯一匹配', async (t) => {
  const { admin } = await environment(t)
  const item = await createNode(admin)
  const documents = Array.from({ length: 100 }, (_, i) => ({
    id: 'kb' + i,
    title: '手册' + i,
    content: '手册',
    keywords: Array.from({ length: 30 }, (_, j) => '词' + i + '-' + j),
  }))
  await admin.call('/knowledge/import', { documents })
  await add(admin)
  const r = await get(admin)
  assert.equal(r.truncated, true)
  assert.deepEqual(find(r).candidates, [item.id])
  assert.equal(find(r).status, 'ambiguous')
  assert.deepEqual(await query(admin, item.id), [])
})

test('标签决策按租户及角色隔离，同名批次、标签和实体互不继承，拒绝跨库实体', async (t) => {
  const { admin, account, browser, guest } = await environment(t)
  const auth = { name: 'admin', password: credential() }
  await admin.call('/tenants', { slug: 'sonic', name: '音频工作区', password: auth.password }, 201)
  const peer = browser(false, 'sonic')
  await peer.call('/auth/login', auth)
  const ownNode = await createNode(admin),
    otherNode = await createNode(peer)
  await add(admin)
  await add(peer)
  const a = await get(admin),
    b = await get(peer)
  assert.deepEqual(find(a).candidates, [ownNode.id])
  assert.deepEqual(find(b).candidates, [otherNode.id])
  assert.ok(!b.nodes.some((n) => n.id === ownNode.id))
  const input = body(find(a), a, 'confirm', ownNode.id)
  const anonymous = browser()
  for (const client of [anonymous, guest, await account('customer'), await account('agent')]) {
    const status = client === anonymous ? 401 : 403
    await client.call(route + '?run=A', undefined, status)
    await client.call(links(ownNode.id), undefined, status)
    await client.call(route, input, status)
  }
  await admin.call(route, input)
  assert.deepEqual(await query(peer, ownNode.id), [])
  await peer.call(route, body(find(b), b, 'confirm', ownNode.id), 400)
  assert.deepEqual(find(await get(peer)), find(b))
  await peer.call(route, body(find(b), b, 'ignore'))
  assert.equal(find(await get(admin)).status, 'confirmed')
  assert.equal(find(await get(peer)).status, 'ignored')
  assert.deepEqual(await query(peer, otherNode.id), [])
  assert.equal((await query(admin, ownNode.id))[0].count, 1)
})

test('确认、忽略、撤销和改绑使用独立修订号，撤销不能令首次打开时的旧决定重新有效', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const a = await createNode(admin),
    b = await createNode(admin, '蓝牙音箱')
  await add(admin)
  const r = await get(admin)
  const original = find(r)
  assert.equal(original.revision, null)
  const initial = body(original, r, 'confirm', a.id)
  await admin.call(route + '?run=A&other=A', undefined, 400)
  await admin.call(links('bad-id'), undefined, 400)
  await admin.call(route, body(original, r, 'reset'), 409)
  for (const invalid of [
    { ...initial, nodeId: undefined },
    { ...initial, nodeRevision: undefined },
    { ...initial, label: '批次没有这个标签' },
    { ...initial, label: '音箱\n' },
    { ...initial, action: 'ignore' },
    { ...initial, action: 'reset' },
    { ...initial, by: 'someone' },
  ])
    await admin.call(route, invalid, 400)
  const saved: TagGroup = await admin.call(route, initial)
  await operator.call(route, body(original, r, 'ignore'), 409)
  const ignore = body(saved, r, 'ignore')
  const skipped: TagGroup = await operator.call(route, ignore)
  assert.equal(skipped.status, 'ignored')
  assert.notEqual(saved.revision, skipped.revision)
  assert.deepEqual(await query(admin, a.id), [])
  await admin.call(route, ignore, 409)
  const cleared: TagGroup = await operator.call(route, body(skipped, r, 'reset'))
  assert.equal(cleared.status, 'suggested')
  assert.ok(cleared.revision && cleared.revision !== skipped.revision)
  await admin.call(route, initial, 409)
  await operator.call(route, body(cleared, r, 'reset'), 409)
  await admin.call(route, body(cleared, r, 'confirm', b.id))
  assert.equal(find(await get(operator)).nodeId, b.id)
  assert.deepEqual(await query(admin, a.id), [])
  assert.equal((await query(admin, b.id))[0].count, 1)
})

test('批次重试不失效，追加样本后旧确认不再覆盖新数据，删除重建不继承历史', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const n = await createNode(admin)
  await add(admin)
  const r = await get(admin)
  const saved: TagGroup = await admin.call(route, body(find(r), r, 'confirm', n.id))
  assert.equal((await add(admin)).unchanged, 1)
  assert.deepEqual(find(await get(admin)), saved)
  await add(admin, 'A', 's2')
  const changed = await get(admin)
  const pending = find(changed)
  assert.notEqual(r.runRevision, changed.runRevision)
  assert.equal(pending.status, 'confirmed')
  assert.equal(pending.sampleIds.length, 2)
  const added = pending.sampleIds.find((id) => !saved.sampleIds.includes(id))!
  assert.deepEqual(pending.pendingSampleIds, [added])
  assert.equal(effectiveTag(pending, added).status, 'stale')
  assert.equal(effectiveTag(pending, saved.sampleIds[0]).status, 'confirmed')
  assert.equal((await query(admin, n.id))[0].count, 1)
  await admin.call(route, body(pending, r, 'confirm', n.id), 409)
  await admin.call(route, body(pending, changed, 'confirm', n.id))
  assert.equal((await query(admin, n.id))[0].count, 2)
  await admin.call('/evidence/remove', { run: 'A', revision: changed.runRevision })
  assert.deepEqual(await query(admin, n.id), [])
  await add(admin)
  await reopenWorkspace()
  const fresh = await get(admin)
  assert.notEqual(fresh.runRevision, r.runRevision)
  assert.equal(find(fresh).status, 'suggested')
  assert.equal(find(fresh).revision, null)
  assert.deepEqual(await query(admin, n.id), [])
})

test('已确认的实体更名后需复核；旧实体指纹被拒，删除后同名实体不会自动重绑', async (t) => {
  const { admin } = await environment(t)
  const n = await createNode(admin)
  await add(admin)
  const before = await get(admin)
  const fingerprint = before.nodes.find((v) => v.id === n.id)?.revision
  assert.ok(fingerprint)
  await admin.call(route, body(find(before), before, 'confirm', n.id))
  const graph: Ontology = await admin.call(
    nodes + '/' + n.id,
    {
      name: '智能音响',
      type: n.type,
      revision: n.revision,
    },
    200,
    'PUT',
  )
  const renamed = graph.nodes.find((v) => v.id === n.id)!
  const after = await get(admin)
  assert.equal(find(after).status, 'stale')
  assert.deepEqual(await query(admin, n.id), [])
  const current = after.nodes.find((v) => v.id === n.id)?.revision
  assert.ok(current && current !== fingerprint)
  const update = body(find(after), after, 'confirm', n.id)
  await admin.call(route, { ...update, nodeRevision: fingerprint }, 409)
  await admin.call(route, update)
  assert.equal((await query(admin, n.id))[0].count, 1)
  await admin.call(nodes + '/' + n.id, { revision: renamed.revision }, 200, 'DELETE')
  const replacement = await createNode(admin)
  assert.equal(find(await get(admin)).status, 'stale')
  assert.deepEqual(await query(admin, n.id), [])
  assert.deepEqual(await query(admin, replacement.id), [])
})

test('外部观测的会话和轮次同本地一致也只是匹配键；仅导入工作台原轮后写入本地引用', async (t) => {
  const { admin, guest } = await environment(t)
  const node = await createNode(admin)
  const { id: sessionId } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + sessionId + '/messages', { text: '营业时间' })
  const state: State = await admin.call('/state')
  const session = state.sessions.find((v) => v.id === sessionId)!
  const turnId = session.messages.find((m) => m.role === 'user')!.id
  const { url } = await admin.call('/evidence')
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/api\/evidence$/)
  const { key } = await admin.call('/evidence/key', { action: 'rotate' })
  const ingest = (source: string) =>
    fetch(url + '/ingest', {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        run: 'A',
        source,
        rows: [
          {
            sampleId: 'imported',
            sessionId,
            turnId,
            ontologyTags: '音箱',
            local: turnId,
            sources: ['studio'],
          },
        ],
      }),
    })
  assert.equal((await ingest('studio')).status, 400)
  const accepted = await ingest('probe')
  assert.equal(accepted.status, 200)
  assert.equal((await accepted.json()).added, 1)
  const report = (): Promise<EvidenceReport> => admin.call('/evidence/report?run=A')
  const first = (await report()).a[0]
  assert.equal(first.local, undefined)
  assert.equal(sourceTurn(first), undefined)
  assert.equal(sourceTurn({ ...first, local: turnId }), undefined)
  assert.deepEqual(first.sources, ['probe'])
  assert.equal(first.data.turnId, turnId)
  const groups = await get(admin)
  assert.deepEqual(find(groups).sampleIds, [first.id])
  await admin.call(route, body(find(groups), groups, 'confirm', node.id))
  assert.equal((await report()).a[0].local, undefined)
  const ontology: Ontology = await admin.call('/knowledge/ontology')
  assert.deepEqual(ontology.tags ?? [], [])
  await admin.call('/evidence/sessions', { run: 'A', sessionId })
  const trusted = await report()
  assert.equal(trusted.a.length, 1)
  assert.equal(trusted.a[0].id, first.id)
  assert.equal(trusted.a[0].local, turnId)
  assert.equal(sourceTurn(trusted.a[0]), turnId)
  assert.equal(sourceTurn({ ...trusted.a[0], local: 'other' }), undefined)
  assert.equal(sourceTurn({ ...trusted.a[0], data: { turnId } }), undefined)
  assert.deepEqual(trusted.a[0].sources, ['probe', 'studio'])
  const pending = find(await get(admin))
  assert.equal(pending.status, 'confirmed')
  assert.deepEqual(pending.pendingSampleIds, [first.id])
  assert.equal(effectiveTag(pending, first.id).status, 'stale')
  assert.deepEqual(await query(admin, node.id), [])
})

test('每租户最多保留 5000 个标签处置，满额仍可复核、撤销，删除批次才释放名额', async (t) => {
  const { admin, dir } = await environment(t)
  await add(admin)
  await add(admin, 'B')
  const a = await get(admin)
  const b = await get(admin, 'run=B')
  const saved: TagGroup = await admin.call(route, body(find(a), a, 'ignore'))
  const db = new DatabaseSync(join(dir, 'evidence.sqlite'))
  try {
    db.exec(`WITH RECURSIVE series(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM series WHERE i<4999)
      INSERT INTO evidence_ontology(run,label_key,batch,version,revision,action,author,at)
      SELECT run, '限额'||i,batch,version,revision,action,author,at FROM evidence_ontology,series`)
    const ignoreB = body(find(b, '音箱', 'B'), b, 'ignore')
    const rejected = await admin.call(route, ignoreB, 400)
    assert.match(rejected.error, /外部标签处置已达上限/)
    const reset: TagGroup = await admin.call(route, body(saved, a, 'reset'))
    assert.notEqual(reset.revision, saved.revision)
    await admin.call(route, ignoreB, 400)
    await admin.call('/evidence/remove', { run: 'A', revision: a.runRevision })
    const ok: TagGroup = await admin.call(route, ignoreB)
    assert.equal(ok.status, 'ignored')
    assert.equal(db.prepare('SELECT count(*) n FROM evidence_ontology').get()?.n, 1)
  } finally {
    db.close()
  }
})

test('默认与例外共用限额，写入失败不会丢失版本或生成多余的占位记录', async (t) => {
  const { admin, dir, reopenWorkspace } = await environment(t)
  const n = await createNode(admin)
  await add(admin)
  await add(admin, 'B')
  const a = await get(admin),
    b = await get(admin, 'run=B')
  const first = find(a),
    second = find(b, '音箱', 'B')
  const saved: TagGroup = await admin.call(route, body(first, a, 'confirm', n.id))
  const db = new DatabaseSync(join(dir, 'evidence.sqlite'))
  try {
    db.exec(`WITH RECURSIVE series(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM series WHERE i<4998)
      INSERT INTO evidence_ontology(run,label_key,batch,version,revision,action,author,at)
      SELECT run, '保留'||i,batch,version,revision,'ignore',author,at FROM evidence_ontology,series`)
    // The first exception on an untouched group requires two slots. Creating
    // the parent must roll back when the second insert exceeds the limit.
    const editB = { ...body(second, b, 'ignore'), sampleId: second.sampleIds[0] }
    assert.match((await admin.call(route, editB, 400)).error, /上限/)
    assert.deepEqual(find(await get(admin, 'run=B'), '音箱', 'B'), second)
    const item: TagGroup = await admin.call(route, {
      ...body(saved, a, 'ignore'),
      sampleId: first.sampleIds[0],
    })
    assert.deepEqual(await query(admin, n.id), [])
    await admin.call(route, body(second, b, 'ignore'), 400)
    const rechecked: TagGroup = await admin.call(route, {
      ...body(item, a, 'confirm', n.id),
      sampleId: first.sampleIds[0],
    })
    assert.equal((await query(admin, n.id))[0].count, 1)
    await admin.call(route, { ...body(rechecked, a, 'reset'), sampleId: first.sampleIds[0] })
    const other: TagGroup = await admin.call(route, body(second, b, 'confirm', n.id))
    assert.match(
      (await admin.call(route, { ...body(other, b, 'ignore'), sampleId: second.sampleIds[0] }, 400)).error,
      /上限/,
    )
    await reopenWorkspace()
    assert.deepEqual(find(await get(admin, 'run=B'), '音箱', 'B'), other)
    await admin.call('/evidence/remove', { run: 'A', revision: a.runRevision })
    await admin.call(route, { ...body(other, b, 'ignore'), sampleId: second.sampleIds[0] })
    await admin.call('/evidence/remove', { run: 'B', revision: b.runRevision })
    assert.equal(db.prepare('SELECT count(*) n FROM evidence_ontology_sample').get()?.n, 0)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    db.close()
  }
})

test('复核视图仅传有版本的决定，按双批次还原候选、样本顺序、例外和撤销锁，版本错配不拼接', async (t) => {
  const { admin } = await environment(t)
  const target = await createNode(admin)
  await createNode(admin, '音箱', 'concept')
  await createNode(admin, 'ＡＢ')
  for (const run of ['A', 'B'])
    await admin.call('/evidence/import', {
      run,
      rows: [
        {
          sampleId: 'first',
          ontologyTags: ['音箱', 'AB', '未复核别名'],
          userText: '仅存在原始报告中的用户内容',
        },
        { sampleId: 'second', ontologyTags: ['ab', '音箱', '未复核别名'] },
      ],
    })
  const both = 'run=A&other=B'
  const data: EvidenceReport = await admin.call('/evidence/report?' + both)
  const before = await get(admin, both)
  const compact = (): Promise<ReviewedTags> => admin.call(route + '?' + both + '&view=reviewed')
  const empty = await compact()
  assert.deepEqual(empty.groups, [])
  assert.deepEqual(hydrateTagReport(empty, data), before)
  const a = find(before)
  await admin.call(route, { ...body(a, before, 'confirm', target.id), sampleId: data.a[1].id })
  const b = find(before, 'AB', 'B')
  const saved: TagGroup = await admin.call(route, body(b, before, 'ignore', undefined, before.otherRevision))
  await admin.call(route, body(saved, before, 'reset', undefined, before.otherRevision))
  const reduced = await compact()
  assert.equal(reduced.groups.length, 2)
  assert.doesNotMatch(JSON.stringify(reduced), /未复核别名|仅存在原始报告中的用户内容|sampleIds/)
  assert.equal(reduced.groups[0].overrides?.[0].sampleId, data.a[1].id)
  assert.deepEqual(hydrateTagReport(reduced, data), await get(admin, both))
  assert.deepEqual(hydrateTagReport({ ...reduced, otherRevision: undefined }, data).groups, [])
  await add(admin, 'A', 's3')
  assert.deepEqual(hydrateTagReport(await compact(), data).groups, [])
  await admin.call(route + '?' + both + '&view=everything', undefined, 400)
})

test('仅有旧版批次处置表时原地升级，复核版本和默认值保留，旧记录可新增单样本处置', async (t) => {
  const { admin, dir, reopenWorkspace } = await environment(t)
  const node = await createNode(admin)
  await add(admin)
  const before = await get(admin)
  const saved: TagGroup = await admin.call(route, body(find(before), before, 'confirm', node.id))
  // Simulate a pre-upgrade database inside the disposable fixture. The old
  // table has a different column order, which must not affect the upsert.
  const db = new DatabaseSync(join(dir, 'evidence.sqlite'))
  try {
    db.exec(`BEGIN IMMEDIATE;
      DROP TRIGGER evidence_ontology_group_limit;
      DROP TABLE evidence_ontology_sample;
      DROP TRIGGER evidence_ontology_remove;
      ALTER TABLE evidence_ontology RENAME TO backup;
      CREATE TABLE evidence_ontology(run TEXT NOT NULL,label_key TEXT NOT NULL,batch TEXT NOT NULL,
        version TEXT NOT NULL,revision TEXT NOT NULL,action TEXT NOT NULL,node TEXT,fingerprint TEXT,
        author TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(run,label_key)) STRICT;
      INSERT INTO evidence_ontology SELECT run,label_key,batch,version,revision,action,node,fingerprint,author,at FROM backup;
      DROP TABLE backup;
      CREATE TRIGGER evidence_ontology_remove AFTER DELETE ON evidence
        BEGIN DELETE FROM evidence_ontology WHERE run=OLD.name; END;
      CREATE TRIGGER evidence_ontology_limit BEFORE INSERT ON evidence_ontology
        WHEN (SELECT count(*) FROM evidence_ontology)>=5000
        AND NOT EXISTS(SELECT 1 FROM evidence_ontology WHERE run=NEW.run AND label_key=NEW.label_key)
        BEGIN SELECT RAISE(ABORT,'外部标签处置已达上限，请清理旧批次'); END;
      COMMIT;`)
  } finally {
    db.close()
  }
  await reopenWorkspace()
  assert.deepEqual(find(await get(admin)), saved)
  const edited: TagGroup = await admin.call(route, {
    ...body(saved, before, 'ignore'),
    sampleId: saved.sampleIds[0],
  })
  assert.equal(edited.nodeId, node.id)
  assert.deepEqual(await query(admin, node.id), [])
  await reopenWorkspace()
  assert.deepEqual(find(await get(admin)), edited)
  await admin.call(route, body(edited, before, 'ignore'))
  assert.equal(find(await get(admin)).status, 'ignored')
})
