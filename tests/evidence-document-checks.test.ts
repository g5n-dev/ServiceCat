import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import type { TagReport } from '../evidenceOntology.ts'
import type { RuleHistory } from '../evidenceRules.ts'
import type { DocumentScope, ReplyCheck, Review, ReviewCapacity } from '../replyChecks.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const ontology = '/evidence/ontology'
const run = '/evidence/reviews/run'
const preview = '/evidence/reviews/preview'
const all = '/evidence/reviews?run=A'
const override = '/evidence/reviews/override'
const draft = '/knowledge/tenant/documents/'
const first = { title: '服务政策', content: '旧文档正文', keywords: ['咨询范围'] }
const next = { ...first, content: '新文档正文' }
const checks: ReplyCheck[] = [
  { id: randomUUID(), type: 'ai', name: '模型评分', threshold: 70, value: '是否正确' },
  { id: randomUUID(), type: 'includes', name: '回复准确', value: '准确' },
  { id: randomUUID(), type: 'excludes', name: '禁用项', value: '停用', enabled: false },
  { id: randomUUID(), type: 'includes', name: '其他意图', value: '寄修', whenIntent: '返修' },
  {
    id: randomUUID(),
    type: 'aiLabel',
    name: '分类',
    value: '分类标准',
    whenIntent: '售前',
    threshold: 70,
    labels: ['甲', '乙'],
    acceptedLabels: ['甲'],
  },
]
async function publish(c: Client, base: string | null = null, items = checks) {
  const history: RuleHistory = await c.call('/evidence/rules/publish', {
    base,
    note: '文档复检',
    gates: [],
    checks: items,
  })
  return history.versions[0].id
}
const read = (c: Client): Promise<TagReport> => c.call(ontology + '?run=A')
function scope(r: TagReport, ref = 'origin', label = 'FAQ'): DocumentScope {
  const node = r.nodes.find((n) => n.type === 'document' && n.ref === ref)!
  return {
    nodeId: node.id,
    nodeRevision: node.revision!,
    label,
    revision: r.groups.find((g) => g.label === label)!.revision!,
  }
}

async function setup(t: TestContext) {
  const env = await environment(t)
  const { admin } = env
  const version = await publish(admin)
  for (const ref of ['origin', 'other']) await admin.call(draft + ref, first, 200, 'PUT')
  const rows = ['one', 'two', 'moved', 'hidden', 'unrelated', 'blank'].map((sampleId) => ({
    sampleId,
    userText: '用户原话' + sampleId,
    reply: sampleId === 'blank' ? undefined : sampleId === 'one' ? '准确回复' : '请稍候',
    intent: '售前',
    ontologyTags: sampleId === 'unrelated' ? '别名' : 'FAQ|别名',
  }))
  const { report }: { report: EvidenceReport } = await admin.call('/evidence/import', { run: 'A', rows })
  const [one, two, moved, hidden, unrelated, blank] = report.a.map((s) => s.id)
  const batch = { run: 'A', revision: report.run.revision, version }
  async function decide(label: string, ref: string, sampleId?: string) {
    const s = scope(await read(admin), ref || 'origin', label)
    return admin.call(ontology, {
      run: 'A',
      runRevision: batch.revision,
      label,
      revision: s.revision,
      sampleId,
      ...(ref ? { action: 'confirm', nodeId: s.nodeId, nodeRevision: s.nodeRevision } : { action: 'ignore' }),
    })
  }
  await decide('FAQ', 'origin')
  await decide('别名', 'origin')
  await decide('FAQ', 'origin', one)
  await decide('FAQ', 'other', moved)
  await decide('FAQ', '', hidden)
  const original = await read(admin)
  for (const ref of ['origin', 'other']) await admin.call(draft + ref, next, 200, 'PUT')
  const updated = await read(admin)
  const request = { ...batch, samples: [one, two], documentScope: scope(updated) }
  return { ...env, request, batch, original, updated, decide, one, two, moved, hidden, unrelated, blank }
}

test('文档复检只记录启用的本地检查与四项版本依据，持久化后不可改判，不重写映射、常规质检或既有人工决定', async (t) => {
  const { admin, account, reopenWorkspace, dir, request, batch, updated, one, two } = await setup(t)
  const operator = await account('operator')
  const prior: Review[] = await admin.call(run, { ...batch, samples: [one] })
  const manual = { id: prior[0].id, status: 'fail', reason: '人工核对不通过' }
  const [ordinary] = await admin.call(override, manual)
  assert.equal(ordinary.manual.status, 'fail')
  const entries: Review[] = await operator.call(run, request)
  assert.equal(entries.length, 3)
  assert.deepEqual(entries[2], ordinary)
  for (const record of entries.slice(0, 2)) {
    assert.deepEqual(record.documentScope, request.documentScope)
    assert.equal(record.model, undefined)
    assert.equal(record.author, 'operator')
    assert.deepEqual(
      record.findings.map((f) => f.id),
      [checks[1].id, checks[3].id],
    )
    assert.deepEqual(
      record.findings.map((f) => f.status),
      [record.sample === one ? 'pass' : 'fail', 'skip'],
    )
  }
  assert.deepEqual(
    entries
      .slice(0, 2)
      .map((e) => e.sample)
      .sort(),
    [one, two].sort(),
  )
  await admin.call(override, { ...manual, id: entries[0].id }, 409)
  const db = new DatabaseSync(join(dir, 'evidence.sqlite'), { readOnly: true })
  try {
    const docs = db
      .prepare('SELECT doc FROM evidence_reviews ORDER BY rowid DESC')
      .all()
      .map((row) => JSON.parse(String(row.doc)))
    assert.deepEqual(docs, entries)
    assert.doesNotMatch(JSON.stringify(docs), /用户原话|文档正文|请稍候|准确回复|分类标准/)
  } finally {
    db.close()
  }
  await reopenWorkspace()
  assert.deepEqual(await admin.call(all), entries)
  assert.deepEqual(await read(admin), updated)
  await admin.call(run, request, 409)
})

test('同标签例外优先，拒绝移到同名文档、忽略、缺少标签或已复核的样本，任意一条不符整批不写', async (t) => {
  const { admin, request, updated, one, two, moved, hidden, unrelated, blank, decide } = await setup(t)
  for (const id of [moved, hidden, unrelated, randomUUID()])
    await admin.call(run, { ...request, samples: [one, id] }, 409)
  await admin.call(run, { ...request, samples: [one, blank] }, 400)
  assert.deepEqual(await admin.call(all), [])
  const transferred = { ...request, samples: [moved], documentScope: scope(updated, 'other') }
  const saved = await admin.call(run, transferred)
  assert.equal(saved.length, 1)
  await decide('FAQ', 'origin')
  await admin.call(run, request, 409)
  const fresh = scope(await read(admin))
  await admin.call(run, { ...request, documentScope: fresh, samples: [two] }, 409)
  const remaining = await admin.call(run, { ...request, documentScope: fresh, samples: [one] })
  assert.equal(remaining.length, 2)
  await decide('FAQ', 'origin', one)
  await admin.call(run, { ...request, documentScope: scope(await read(admin)), samples: [one] }, 409)
  assert.deepEqual(await admin.call(all), remaining)
})

test('文档回改、版本不存在、样本批次更新和删除均拒绝旧请求，显式选择仍存在的历史规则版本可复检', async (t) => {
  const { admin, request, original, batch } = await setup(t)
  await admin.call(run, { ...request, documentScope: scope(original) }, 409)
  await admin.call(run, { ...request, version: randomUUID() }, 409)
  const newer = await publish(admin, batch.version)
  await admin.call(draft + 'origin', first, 200, 'PUT')
  await admin.call(run, request, 409)
  await admin.call(run, { ...request, documentScope: scope(original) }, 409)
  const documentScope = scope(await read(admin))
  assert.notEqual(documentScope.nodeRevision, scope(original).nodeRevision)
  const current = { ...request, documentScope }
  const old: Review[] = await admin.call(run, current)
  assert.ok(old.length === 2 && old.every((r) => r.version === batch.version))
  assert.equal((await admin.call(run, { ...current, version: newer })).length, 4)
  const { report } = await admin.call('/evidence/import', {
    run: 'A',
    rows: [{ sampleId: 'one', success: true }],
  })
  await admin.call(run, { ...current, documentScope: scope(await read(admin), 'origin', '别名') }, 409)
  assert.equal((await admin.call(all)).length, 4)
  await admin.call('/evidence/remove', { run: 'A', revision: report.run.revision })
  await admin.call(run, current, 409)
})

test('范围字段严格校验、权限和租户隔离，不接受模型选项、纯 AI 或仅有禁用本地项的版本', async (t) => {
  const { admin, account, guest, browser, request, batch, one, updated } = await setup(t)
  const edit = { ...request, samples: [one] }
  for (const patch of [
    { nodeId: 'x' },
    { nodeRevision: 'F'.repeat(64) },
    { revision: null },
    { label: '  ' },
    { label: '隐\n藏' },
    { label: '🧪'.repeat(81) },
    { content: '正文' },
  ])
    await admin.call(run, { ...edit, documentScope: { ...edit.documentScope, ...patch } }, 400)
  const nonDoc = updated.nodes.find((n) => n.type === 'intent')!
  await admin.call(
    run,
    { ...edit, documentScope: { ...edit.documentScope, nodeId: nonDoc.id, nodeRevision: nonDoc.revision } },
    409,
  )
  for (const patch of [{ confirm: true }, { modelId: 'placeholder' }])
    assert.match((await admin.call(run, { ...edit, ...patch }, 400)).error, /仅支持本地规则/)
  const aiOnly = await publish(admin, batch.version, [checks[0], checks[2], checks[4]])
  await admin.call(run, { ...edit, version: aiOnly }, 400)
  await browser().call(run, edit, 401)
  for (const blocked of [guest, await account('customer'), await account('agent')])
    await blocked.call(run, edit, 403)
  const password = credential()
  await admin.call('/tenants', { slug: 'doc-peer', name: '独立工作区', password }, 201)
  const peer = browser(false, 'doc-peer')
  await peer.call('/auth/login', { name: 'admin', password })
  await peer.call(run, edit, 409)
  assert.deepEqual(await admin.call(all), [])
  const local = await publish(admin, aiOnly, [checks[3]])
  const entries: Review[] = await admin.call(run, { ...edit, version: local })
  assert.deepEqual(
    entries[0].findings.map((f) => f.status),
    ['skip'],
  )
})

test('并发复检仅一次成功，别名拼写不能绕过查重，另一标签范围可单独保存', async (t) => {
  const { admin, account, request, updated, one, two } = await setup(t)
  const operator = await account('operator')
  const edited = { ...request, samples: [one] }
  const results = await Promise.allSettled([admin.call(run, edited), operator.call(run, edited)])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  const conflict = results.find((r) => r.status === 'rejected')
  assert.equal(conflict?.reason.actual, 409)
  await admin.call(
    run,
    { ...request, samples: [two, one], documentScope: { ...request.documentScope, label: 'ｆａｑ' } },
    409,
  )
  assert.equal((await admin.call(all)).length, 1)
  const distinct = { ...request, documentScope: scope(updated, 'origin', '别名') }
  assert.equal((await operator.call(run, distinct)).length, 3)
})

test('写事务前改版、变更组锁或移除规则均整批拒绝，第二条插入失败回滚后可重试', async (t) => {
  const { dir, admin, request, batch, two } = await setup(t)
  const peer = new DatabaseSync(join(dir, 'evidence.sqlite'))
  t.after(() => peer.close())
  const begin = DatabaseSync.prototype.exec
  let race: (() => void) | undefined
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (race && sql === 'BEGIN IMMEDIATE' && this.location()?.endsWith('/evidence.sqlite')) {
      const act = race
      race = undefined
      act()
    }
    return begin.call(this, sql)
  })
  race = () => {
    peer.prepare("UPDATE evidence_ontology SET revision=? WHERE label_key='faq'").run(randomUUID())
  }
  await admin.call(run, request, 409)
  assert.equal(race, undefined)
  const locked = { ...request, documentScope: scope(await read(admin)) }
  race = () => {
    const knowledge = new DatabaseSync(join(dir, 'tenant-knowledge.sqlite'))
    try {
      knowledge
        .prepare("UPDATE articles SET draft=json_set(draft,'$.content',?) WHERE id='origin'")
        .run('临时换版')
    } finally {
      knowledge.close()
    }
  }
  await admin.call(run, locked, 409)
  assert.equal(race, undefined)
  const current = { ...request, documentScope: scope(await read(admin)) }
  assert.notEqual(current.documentScope.nodeRevision, locked.documentScope.nodeRevision)
  const temporary = await publish(admin, batch.version)
  race = () => {
    peer.prepare('DELETE FROM evidence_rule_versions WHERE id=?').run(temporary)
  }
  await admin.call(run, { ...current, version: temporary }, 409)
  assert.equal(race, undefined)
  peer.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON evidence_reviews
   WHEN json_extract(NEW.doc,'$.sample')='${two}' BEGIN SELECT RAISE(ABORT,'second-failed'); END;`)
  assert.match((await admin.call(run, current, 400)).error, /second-failed/)
  assert.deepEqual(await admin.call(all), [])
  peer.exec('DROP TRIGGER reject_second')
  assert.equal((await admin.call(run, current)).length, 2)
})

test('复检记录不参与偏好学习，不用缩减后的检查项错位替代原规则评分', async (t) => {
  const { admin, request, batch, one } = await setup(t)
  const { report: b } = await admin.call('/evidence/import', {
    run: 'B',
    rows: [{ sampleId: 'one', userText: '用户原话one', reply: '另一个回答' }],
  })
  const params = { run: 'A', other: 'B', version: batch.version, revA: batch.revision, revB: b.run.revision }
  await admin.call(run, { ...batch, samples: [one] })
  const before = await admin.call('/evidence/preference/vote', {
    ...params,
    a: one,
    b: b.a[0].id,
    choice: 'a',
    reason: '符合标准',
    previous: null,
  })
  assert.equal(before.train + before.test, 1)
  await admin.call(run, { ...request, samples: [one] })
  assert.deepEqual(await admin.call('/evidence/preference', params), before)
})

test('两租户共享发布文档与同名业务编号，只查各自标签和回复质检', async (t) => {
  const { admin, browser, reopenWorkspace } = await environment(t)
  const shared = '/knowledge/platform/documents/origin'
  await admin.call(shared, { ...first, publish: true }, 200, 'PUT')
  async function tenant(slug: string, reply: string) {
    const auth = { name: 'admin', password: credential() }
    await admin.call('/tenants', { slug, name: slug, password: auth.password }, 201)
    const c = browser(false, slug)
    const login = () => c.call('/auth/login', auth)
    await login()
    const version = await publish(c)
    const { report }: { report: EvidenceReport } = await c.call('/evidence/import', {
      run: 'A',
      rows: [
        { sampleId: 'case-1', reply, ontologyTags: 'FAQ' },
        { sampleId: 'case-2', reply, ontologyTags: 'FAQ' },
      ],
    })
    const original = scope(await read(c))
    await c.call(ontology, {
      run: 'A',
      label: 'FAQ',
      revision: null,
      action: 'confirm',
      nodeId: original.nodeId,
      nodeRevision: original.nodeRevision,
      runRevision: report.run.revision,
      sampleId: report.a[0].id,
    })
    const request = async () => ({
      run: 'A',
      revision: report.run.revision,
      version,
      documentScope: scope(await read(c)),
      samples: [report.a[0].id],
    })
    return { c, login, request, report }
  }
  const a = await tenant('scope-a', '准确回复')
  const b = await tenant('scope-b', '旧条款')
  await admin.call(shared, next, 200, 'PUT')
  const old = await a.request()
  await a.c.call(run, old, 409)
  await admin.call(shared, { ...next, publish: true }, 200, 'PUT')
  const left = await a.request(),
    right = await b.request()
  assert.equal(left.documentScope.nodeId, right.documentScope.nodeId)
  assert.equal(left.documentScope.nodeRevision, right.documentScope.nodeRevision)
  assert.notEqual(left.documentScope.nodeRevision, old.documentScope.nodeRevision)
  assert.notEqual(left.documentScope.revision, right.documentScope.revision)
  for (const bad of [
    right,
    { ...left, documentScope: right.documentScope },
    { ...left, version: right.version },
    { ...left, samples: right.samples },
    { ...left, samples: [a.report.a[1].id] },
  ])
    await a.c.call(run, bad, 409)
  assert.deepEqual(await a.c.call(all), [])
  const [firstReview]: Review[] = await a.c.call(run, left)
  assert.deepEqual(await b.c.call(all), [])
  const [secondReview]: Review[] = await b.c.call(run, right)
  assert.equal(firstReview.findings[0].status, 'pass')
  assert.equal(secondReview.findings[0].status, 'fail')
  await reopenWorkspace()
  await a.login()
  await b.login()
  assert.deepEqual(await a.c.call(all), [firstReview])
  assert.deepEqual(await b.c.call(all), [secondReview])
})

test('501 条改版记录与普通质检共用上限并随批次清理', async (t) => {
  const { admin, dir } = await environment(t)
  const version = await publish(admin)
  await admin.call(draft + 'origin', first, 200, 'PUT')
  const { report }: { report: EvidenceReport } = await admin.call('/evidence/import', {
    run: 'A',
    rows: Array.from({ length: 501 }, (_, i) => ({
      sampleId: String(i),
      userText: '服务期限' + i,
      reply: i % 2 ? '准确回复' : '仍需完善',
      ontologyTags: ['FAQ'],
    })),
  })
  const batch = { run: 'A', revision: report.run.revision, version }
  const original = scope(await read(admin))
  await admin.call(ontology, {
    run: 'A',
    label: 'FAQ',
    revision: null,
    action: 'confirm',
    nodeId: original.nodeId,
    nodeRevision: original.nodeRevision,
    runRevision: batch.revision,
  })
  const ids = report.a.map((row) => row.id)
  const [prior]: Review[] = await admin.call(run, { ...batch, samples: [ids.at(-1)] })
  await admin.call(draft + 'origin', next, 200, 'PUT')
  const current = await read(admin)
  const job = { ...batch, documentScope: scope(current) }
  let rows: Review[] = []
  for (let i = 0; i < 5; i++) {
    const input = { ...job, samples: ids.slice(i * 100, (i + 1) * 100) }
    const plan: ReviewCapacity = await admin.call(preview, input)
    assert.equal(plan.evict, i === 4 ? 1 : 0)
    assert.equal(plan.documents, 0)
    if (plan.evict) {
      await admin.call(run, input, 409)
      assert.deepEqual(await admin.call(all), rows)
    }
    rows = await admin.call(run, { ...input, retentionRevision: plan.evict ? plan.revision : undefined })
    assert.equal(rows.length, Math.min((i + 1) * 100 + 1, 500))
  }
  assert.equal(rows.filter((row) => row.id === prior.id).length, 0)
  assert.equal(rows.filter((row) => row.documentScope).length, 500)
  await admin.call(run, { ...job, samples: [ids[499], ids[500]] }, 409)
  await admin.call(preview, { ...job, samples: [ids[499], ids[500]] }, 409)
  const last = { ...job, samples: [ids[500]] }
  const plan: ReviewCapacity = await admin.call(preview, last)
  assert.equal(plan.documents, 1)
  assert.equal(plan.groups[0].documents, 1)
  const ordinary: ReviewCapacity = await admin.call(preview, { ...batch, samples: last.samples })
  await admin.call(run, { ...last, retentionRevision: ordinary.revision }, 409)
  assert.deepEqual(await admin.call(all), rows)
  rows = await admin.call(run, { ...last, retentionRevision: plan.revision })
  assert.equal(rows.length, 500)
  assert.equal(rows.filter((row) => row.sample === ids[0]).length, 0)
  assert.deepEqual((await read(admin)).groups, current.groups)
  const db = new DatabaseSync(join(dir, 'evidence.sqlite'), { readOnly: true })
  try {
    const check = () => db.prepare('SELECT count(*) n FROM evidence_reviews').get()!.n
    assert.equal(check(), 500)
    const request = { run: 'A', revision: batch.revision }
    await admin.call('/evidence/remove', request)
    assert.equal(check(), 0)
    assert.equal(db.prepare('pragma integrity_check').get()!.integrity_check, 'ok')
  } finally {
    db.close()
  }
})
