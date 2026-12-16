import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import type { LinkedRuns, TagGroup, TagReport } from '../evidenceOntology.ts'
import type { KnowledgeScope, LibraryView } from '../knowledge.ts'
import type { Ontology } from '../ontology.ts'
import { credential, environment } from './httpFixture.ts'

type Env = Awaited<ReturnType<typeof environment>>
type Client = Env['admin']
const original = {
  title: '售后保修政策',
  category: '售后',
  content: '保修七天，凭购物凭证办理。',
  keywords: ['保修时限', '保修范围'],
}
const changed = { ...original, content: '保修十四天，凭购物凭证办理。' }
const path = '/evidence/ontology'
const draft = '/knowledge/tenant/documents/warranty'
const live = '/knowledge/platform/documents/warranty'
const read = (c: Client): Promise<TagReport> => c.call(path + '?run=A')
const graph = (c: Client): Promise<Ontology> => c.call('/knowledge/ontology')
const article = async (c: Client, scope: KnowledgeScope, id = 'warranty') => {
  const data: LibraryView = await c.call('/knowledge')
  return data[scope].find((x) => x.id === id)!
}
const upload = async (c: Client): Promise<EvidenceReport> =>
  (
    await c.call('/evidence/import', {
      run: 'A',
      rows: [{ sampleId: 's', ontologyTags: '保修' }],
    })
  ).report
async function tenant(env: Env, slug: string) {
  const auth = { name: 'admin', password: credential() }
  await env.admin.call('/tenants', { slug, name: '独立工作区', password: auth.password }, 201)
  const c = env.browser(false, slug)
  const login = () => c.call('/auth/login', auth)
  await login()
  return { c, login }
}
function doc(r: Pick<TagReport, 'nodes'>, scope: KnowledgeScope, id = 'warranty') {
  const node = r.nodes.find((n) => n.type === 'document' && n.source === scope && n.ref === id)
  assert.ok(node)
  return node
}
function confirm(r: TagReport, scope: KnowledgeScope) {
  const node = doc(r, scope)
  return {
    run: 'A',
    runRevision: r.runRevision,
    revision: r.groups[0].revision,
    label: '保修',
    action: 'confirm',
    nodeId: node.id,
    nodeRevision: node.revision,
  }
}
const links = (c: Client, nodeId: string) => c.call(path + '/links?nodeId=' + nodeId)
const hash = (fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex')

test('迁移前的六列文章与旧确认保持同一指纹和发布锁，重开不回填，首次改版才失效', async (t) => {
  const env = await environment(t)
  const slug = 'old-warranty'
  const { c, login } = await tenant(env, slug)
  const data = await upload(c)
  const toggle = (enabled: boolean) => env.admin.call('/tenants/' + slug, { enabled }, 200, 'PATCH')
  await toggle(false)
  // Construct the prior SQLite formats only in this disabled test tenant.
  const dir = join(env.dir, 'tenants', slug)
  const dbPath = join(dir, 'tenant-knowledge.sqlite')
  const db = new DatabaseSync(dbPath)
  const id = 'a'.repeat(32)
  const json = JSON.stringify({ id: 'warranty', ...original })
  const at = 1700000000000
  const lock = hash(['warranty', json, at, null, null])
  const fingerprint = hash([id, 'document', 'tenant', original.title, 'warranty', null, null])
  const revision = randomUUID()
  try {
    db.exec(
      'DROP TABLE articles; CREATE TABLE articles(id TEXT PRIMARY KEY,draft TEXT,updatedAt INTEGER,live TEXT,publishedAt INTEGER,entityId TEXT)',
    )
    db.prepare("INSERT INTO articles VALUES('warranty',?,?,NULL,NULL,?)").run(json, at, id)
  } finally {
    db.close()
  }
  const previous = new DatabaseSync(join(dir, 'evidence.sqlite'))
  try {
    previous
      .prepare(
        `INSERT INTO evidence_ontology(run,label_key,batch,version,revision,action,node,fingerprint,author,at)
      VALUES('A','保修',?,?,?,'confirm',?,?,'legacy',?)`,
      )
      .run(data.run.id, data.run.revision, revision, id, fingerprint, at)
  } finally {
    previous.close()
  }
  await toggle(true)
  await login()
  async function stillApproved() {
    const r = await read(c)
    assert.equal(doc(r, 'tenant').revision, fingerprint)
    assert.equal(r.groups[0].status, 'confirmed')
    assert.equal(r.groups[0].by, 'legacy')
    assert.equal(r.groups[0].revision, revision)
    assert.equal((await article(c, 'tenant')).revision, lock)
    assert.equal((await links(c, id)).runs.length, 1)
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(
        db.prepare("SELECT evidenceRevision FROM articles WHERE id='warranty'").get()!.evidenceRevision,
        null,
      )
    } finally {
      db.close()
    }
  }
  await stillApproved()
  await env.reopenWorkspace()
  await stillApproved()
  await c.call(draft, { ...changed, revision: lock }, 200, 'PUT')
  assert.equal((await read(c)).groups[0].status, 'stale')
  assert.deepEqual(await links(c, id), { runs: [] })
})

test('租户正文改动即使仍是草稿也要求复核，既有锁拒绝确认，发布和撤回本身不改变草稿依据', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  await admin.call(draft, { ...original, publish: true }, 200, 'PUT')
  const data = await upload(admin)
  const r = await read(admin)
  const old = confirm(r, 'tenant')
  const previous: TagGroup = await admin.call(path, old)
  const initial = await article(admin, 'tenant')
  await admin.call(draft, { ...changed, revision: initial.revision }, 200, 'PUT')
  const next = await read(admin)
  assert.equal(next.groups[0].status, 'stale')
  assert.equal(doc(next, 'tenant').id, old.nodeId)
  assert.notEqual(doc(next, 'tenant').revision, old.nodeRevision)
  assert.deepEqual(await links(admin, old.nodeId), { runs: [] })
  const query = new URLSearchParams({
    run: 'A',
    runRevision: data.run.revision,
    revision: previous.revision!,
    sampleId: data.a[0].id,
    label: '保修',
  })
  assert.equal((await admin.call(path + '/trace?' + query)).reason, 'entity')
  await admin.call(path, { ...old, revision: previous.revision }, 409)
  assert.deepEqual(await read(admin), next)
  const current = await article(admin, 'tenant')
  assert.equal(current.live?.content, original.content)
  await admin.call(
    '/knowledge/tenant/publish',
    { items: [{ id: initial.id, revision: initial.revision }] },
    409,
  )
  const approved: TagGroup = await admin.call(path, confirm(next, 'tenant'))
  await admin.call('/knowledge/tenant/publish', { items: [{ id: current.id, revision: current.revision }] })
  assert.deepEqual((await read(admin)).groups[0], approved)
  await admin.call(draft + '/withdraw', {})
  await reopenWorkspace()
  const reopened = await read(admin)
  assert.equal(doc(reopened, 'tenant').revision, doc(next, 'tenant').revision)
  assert.deepEqual(reopened.groups[0], approved)
})

test('PUT 和批量导入同文异序不失效，修改及还原标题、类别、正文、关键词均不能复活旧决定', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  await admin.call(draft, original, 200, 'PUT')
  await upload(admin)
  const start = await read(admin)
  const approved = await admin.call(path, confirm(start, 'tenant'))
  const baseline = doc(start, 'tenant')
  const visible = doc(await graph(admin), 'tenant')
  const batch = (doc: typeof original) =>
    admin.call('/knowledge/import', { documents: [{ ...doc, id: 'warranty' }] })
  await batch(original)
  assert.deepEqual((await read(admin)).groups[0], approved)
  await admin.call(draft, original, 200, 'PUT')
  assert.deepEqual((await read(admin)).groups[0], approved)
  const unrelated = start.nodes.find((n) => n.type === 'intent')!
  const seen = new Set([baseline.revision])
  for (const field of [
    { title: '保修新规' },
    { category: '服务' },
    { content: changed.content },
    { keywords: ['维修时限'] },
  ]) {
    const current = await read(admin)
    if (current.groups[0].status === 'stale') await admin.call(path, confirm(current, 'tenant'))
    for (const value of [{ ...original, ...field }, original]) {
      await batch(value)
      const changed = await read(admin)
      const document = doc(changed, 'tenant')
      assert.equal(document.id, baseline.id)
      assert.ok(document.revision && !seen.has(document.revision), Object.keys(field)[0])
      seen.add(document.revision)
      assert.equal(changed.groups[0].status, 'stale')
      assert.deepEqual(
        changed.nodes.find((n) => n.id === unrelated.id),
        unrelated,
      )
    }
  }
  await reopenWorkspace()
  const final = await read(admin)
  assert.equal(final.groups[0].status, 'stale')
  assert.deepEqual(await links(admin, baseline.id), { runs: [] })
  assert.deepEqual(doc(await graph(admin), 'tenant'), visible)
  assert.equal(visible.revision, undefined)
  assert.doesNotMatch(JSON.stringify([final, await graph(admin)]), /保修七天|保修十四天|evidenceRevision/)
})

test('平台未发布改版不影响其他租户，发布后同一平台实体的默认与单条例外均需重审', async (t) => {
  const env = await environment(t)
  const { admin } = env
  const { c } = await tenant(env, 'partner')
  await admin.call(live, { ...original, publish: true }, 200, 'PUT')
  await c.call(draft, original, 200, 'PUT')
  await upload(admin)
  const peer = await upload(c)
  const r = await read(admin)
  const a = await read(c)
  const platform = doc(a, 'platform')
  assert.deepEqual(platform, doc(r, 'platform'))
  await admin.call(path, confirm(r, 'platform'))
  await c.call(path, confirm(a, 'tenant'))
  const own = await read(c)
  const override = { ...confirm(own, 'platform'), sampleId: peer.a[0].id }
  const saved: TagGroup = await c.call(path, override)
  await c.call(live, changed, 403, 'PUT')
  await admin.call(live, changed, 200, 'PUT')
  assert.equal((await article(c, 'platform')).content, original.content)
  assert.equal((await read(admin)).groups[0].status, 'confirmed')
  assert.deepEqual((await read(c)).groups[0], saved)
  assert.deepEqual(doc(await read(c), 'platform'), platform)
  const lock = await article(admin, 'platform')
  await admin.call('/knowledge/platform/publish', { items: [{ id: lock.id, revision: lock.revision }] })
  assert.equal((await read(admin)).groups[0].status, 'stale')
  const fresh = await read(c)
  assert.equal(fresh.groups[0].status, 'confirmed')
  assert.equal(fresh.groups[0].overrides?.[0].status, 'stale')
  assert.deepEqual(doc(fresh, 'tenant'), doc(a, 'tenant'))
  assert.equal(doc(fresh, 'platform').id, platform.id)
  assert.notEqual(doc(fresh, 'platform').revision, platform.revision)
  await c.call(path, { ...override, revision: saved.revision }, 409)
  assert.deepEqual(await links(c, platform.id), { runs: [] })
  assert.deepEqual(await links(c, doc(a, 'tenant').id), { runs: [] })
  await c.call(path, { ...confirm(fresh, 'platform'), sampleId: peer.a[0].id })
  assert.equal((await links(c, platform.id)).runs.length, 1)
  assert.deepEqual(await links(admin, platform.id), { runs: [] })
})

test('平台批量发布回滚同时回滚文档复核依据，重新发布原版不能恢复旧确认', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const second = '/knowledge/platform/documents/another'
  for (const url of [live, second]) await admin.call(url, { ...original, publish: true }, 200, 'PUT')
  await upload(admin)
  const start = await read(admin)
  const saved = await admin.call(path, confirm(start, 'platform'))
  await admin.call(live, { ...original, keywords: ['新版保修'] }, 200, 'PUT')
  await admin.call(second, changed, 200, 'PUT')
  const items = ((await admin.call('/knowledge')) as LibraryView).platform.map(({ id, revision }) => ({
    id,
    revision,
  }))
  const a = items.find((x) => x.id === 'warranty')!,
    b = items.find((x) => x.id === 'another')!
  await admin.call('/knowledge/platform/publish', { items: [a, { ...b, revision: '0'.repeat(64) }] }, 409)
  assert.deepEqual((await read(admin)).groups[0], saved)
  assert.equal((await article(admin, 'platform')).revision, a.revision)
  await admin.call('/knowledge/platform/publish', { items: [a, b] })
  assert.equal((await read(admin)).groups[0].status, 'stale')
  await admin.call(live, { ...original, publish: true }, 200, 'PUT')
  await reopenWorkspace()
  const restored = await read(admin)
  assert.equal(restored.groups[0].status, 'stale')
  assert.notEqual(doc(restored, 'platform').revision, doc(start, 'platform').revision)
})

test('文档预览只读对应租户和平台可见版本，同毫秒改版、回改和撤回后旧入口均返回 409', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const { c } = await tenant(env, 'preview-reader')
  const operator = await env.account('operator')
  const frozen = Date.now()
  t.mock.method(Date, 'now', () => frozen)
  await admin.call(draft, changed, 200, 'PUT')
  await admin.call(live, { ...original, publish: true }, 200, 'PUT')
  await upload(admin)
  const start = await read(admin)
  function url(r: TagReport, scope: KnowledgeScope) {
    const n = doc(r, scope)
    return (
      '/knowledge/review-document?' + new URLSearchParams({ scope, nodeId: n.id, nodeRevision: n.revision! })
    )
  }
  const local = url(start, 'tenant')
  const old = url(start, 'platform')
  assert.deepEqual(await operator.call(local), { ...changed, status: 'draft' })
  await c.call(local, undefined, 409)
  await guest.call(old, undefined, 403)
  await admin.call(live, { ...original, title: '未发布标题', category: '服务' }, 200, 'PUT')
  assert.deepEqual(await c.call(old), { ...original, status: 'published' })
  await admin.call(live, { ...original, category: '服务', publish: true }, 200, 'PUT')
  await c.call(old, undefined, 409)
  const middle = url(await read(admin), 'platform')
  assert.deepEqual(await c.call(middle), { ...original, category: '服务', status: 'published' })
  await admin.call(live, { ...original, publish: true }, 200, 'PUT')
  await c.call(middle, undefined, 409)
  await c.call(old, undefined, 409)
  const latest = url(await read(admin), 'platform')
  assert.deepEqual(await c.call(latest), { ...original, status: 'published' })
  await admin.call(live + '/withdraw', {})
  await c.call(latest, undefined, 409)
})

const changesURL = (id: string) => path + '/links?nodeId=' + id + '&include=changes'

test('文档改版反查按标签去重，默认和例外各自重审，不把增量样本或同名文档计入改版', async (t) => {
  const { admin } = await environment(t)
  const name = 'other'
  await admin.call(draft, original, 200, 'PUT')
  await admin.call('/knowledge/tenant/documents/' + name, original, 200, 'PUT')
  const { report }: { report: EvidenceReport } = await admin.call('/evidence/import', {
    run: 'A',
    rows: ['x', 'y'].map((sampleId) => ({ sampleId, ontologyTags: '保修|延保|售后|替代' })),
  })
  const [x, y] = report.a.map((s) => s.id)
  const data = await read(admin)
  const id = doc(data, 'tenant').id
  const other = doc(data, 'tenant', name).id
  assert.notEqual(id, other)
  const assign = async (label: string, nodeId: string, sampleId?: string) => {
    const r = await read(admin)
    await admin.call(path, {
      ...confirm(r, 'tenant'),
      label,
      sampleId,
      nodeId,
      nodeRevision: r.nodes.find((n) => n.id === nodeId)!.revision,
      revision: r.groups.find((g) => g.label === label)!.revision,
    })
  }
  await assign('保修', id)
  await assign('保修', id, x)
  await assign('延保', id)
  // Both members override this default; the default itself still needs review.
  await assign('延保', other, x)
  await assign('延保', other, y)
  await assign('售后', other)
  await assign('售后', id, x)
  await assign('替代', other)
  const unchanged = {
    runs: [{ run: 'A', revision: data.runRevision, count: 2, labels: ['延保', '售后', '替代'] }],
    changes: [],
  }
  assert.deepEqual(await admin.call(changesURL(other)), unchanged)
  async function verify(count: number, active: string[], pending: string[], revision = data.runRevision) {
    const runs = count ? [{ run: 'A', revision, count, labels: active }] : []
    const changes = pending.length ? [{ run: 'A', revision, labels: pending }] : []
    assert.deepEqual(await links(admin, id), { runs })
    assert.deepEqual(await admin.call(changesURL(id)), { runs, changes })
  }
  await verify(2, ['保修', '售后'], [])
  await admin.call(draft, changed, 200, 'PUT')
  const all = ['保修', '延保', '售后']
  await verify(0, [], all)
  assert.deepEqual(await admin.call(changesURL(other)), unchanged)
  await assign('保修', id)
  // One live sample and one older exception can coexist under this label.
  await verify(1, ['保修'], all)
  await assign('保修', id, x)
  await verify(2, ['保修'], ['延保', '售后'])
  await assign('延保', id)
  await verify(2, ['保修'], ['售后'])
  await assign('售后', id, x)
  await verify(2, ['保修', '售后'], [])
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 'x', responseMs: 10 }] })
  const modified = await read(admin)
  assert.notEqual(modified.runRevision, data.runRevision)
  assert.equal(modified.groups[0].overrides?.[0].status, 'stale')
  await verify(1, ['保修'], [], modified.runRevision)
})

test('改版列表按批次和工作区隔离，仅允许管理与运营显式请求 changes', async (t) => {
  const env = await environment(t)
  const { admin, guest, account, browser } = env
  const { c } = await tenant(env, 'doc-links')
  const operator = await account('operator')
  await admin.call(live, { ...original, publish: true }, 200, 'PUT')
  async function bind(client: Client, run: string, label: string) {
    await client.call('/evidence/import', {
      run,
      rows: [{ sampleId: 'same', ontologyTags: label, userText: '隐藏原话' }],
    })
    const r: TagReport = await client.call(path + '?run=' + run)
    const request = { ...confirm(r, 'platform'), run, label }
    await client.call(path, request)
    return { run, revision: r.runRevision, labels: [label] }
  }
  const first = await bind(admin, 'A', '门店保修')
  const second = await bind(admin, 'B', '门店保修')
  const peer = await bind(c, 'A', '另一租户的标签')
  const id = doc(await read(admin), 'platform').id
  assert.equal(doc(await read(c), 'platform').id, id)
  const url = changesURL(id)
  const base = path + '/links?nodeId=' + id
  for (const value of ['', '1', 'true', 'Changes', 'changes&include=changes', 'changes&run=A'])
    await admin.call(base + '&include=' + value, undefined, 400)
  await browser().call(url, undefined, 401)
  for (const blocked of [guest, await account('agent'), await account('customer')])
    await blocked.call(url, undefined, 403)
  await admin.call(live, { ...changed, publish: true }, 200, 'PUT')
  const own: LinkedRuns = await operator.call(url)
  assert.deepEqual(own.runs, [])
  assert.deepEqual(
    own.changes?.toSorted((a, b) => a.run.localeCompare(b.run)),
    [first, second],
  )
  assert.deepEqual(await c.call(url), { runs: [], changes: [peer] })
  assert.deepEqual(await links(c, id), { runs: [] })
  await operator.call(path, { ...confirm(await read(operator), 'platform'), label: '门店保修' })
  const runs = [{ ...first, count: 1 }]
  assert.deepEqual(await links(admin, id), { runs })
  assert.deepEqual(await admin.call(url), { runs, changes: [second] })
  assert.deepEqual(await c.call(url), { runs: [], changes: [peer] })
})
