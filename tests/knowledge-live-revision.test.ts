import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { DocumentEntry, KnowledgeScope, Match } from '../knowledge.ts'
import type { Ontology, OntologyNode } from '../ontology.ts'
import type { State } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

type Env = Awaited<ReturnType<typeof environment>>
type Client = Env['admin']
const id = 'warranty'
const query = '耳机保修多久'
const original = { title: '耳机保修', keywords: ['耳机保修'], category: '售后', content: '耳机保修三年。' }
const next = { ...original, title: '耳机保修新规', content: '耳机保修四年。' }
const token = /^[0-9a-f]{32}$/
const documentPath = (scope: KnowledgeScope) => '/knowledge/' + scope + '/documents/' + id
const url = documentPath('tenant')
const shared = documentPath('platform')
const search = (c: Client): Promise<Match[]> => c.call('/knowledge/search', { query })
const list = (c: Client, scope: KnowledgeScope = 'tenant'): Promise<DocumentEntry[]> =>
  c.call('/knowledge').then((data) => data[scope])
const get = async (c: Client, scope: KnowledgeScope = 'tenant') =>
  (await list(c, scope)).find((d) => d.id === id)!
const star = async (c: Client, scope: KnowledgeScope = 'tenant') => {
  const graph: Ontology = await c.call('/knowledge/ontology')
  return graph.nodes.find((n) => n.type === 'document' && n.source === scope && n.ref === id)
}
async function readPublished(c: Client, scope: KnowledgeScope = 'tenant') {
  const row = await get(c, scope)
  const doc = await star(c, scope)
  const match = (await search(c)).find((x) => x.scope === scope && x.id === id)
  assert.ok(doc && match)
  assert.match(row.entityId!, token)
  assert.match(row.liveRevision!, token)
  assert.notEqual(row.entityId, row.liveRevision)
  assert.equal(doc.id, row.entityId)
  assert.equal(doc.liveRevision, row.liveRevision)
  assert.equal(match.entityId, row.entityId)
  assert.equal(match.liveRevision, row.liveRevision)
  assert.equal(match.title, (row.live ?? row).title)
  assert.equal(match.passage, (row.live ?? row).content)
  return row
}
async function customerTurn(c: Client) {
  const s = await c.call('/sessions', {}, 201)
  assert.deepEqual(await c.call('/sessions/' + s.id + '/messages', { text: query }), { ok: true })
  return s.id as string
}
function resultFor(state: State, sessionId: string) {
  const job = state.tasks.find((job) => job.sessionId === sessionId && job.capabilityId === 'knowledge.query')
  assert.equal(job?.status, 'completed')
  const completed = state.events.find((e) => e.type === 'execution.completed' && e.taskId === job.id)
  assert.deepEqual(completed?.data.result, job.result)
  return job.result as {
    documentId: string
    documentRevision?: string
    documentEntityId: string
    message: string
    source: { title: string; scope: string }
  }
}
async function tenant(env: Env, slug: string) {
  const password = credential()
  await env.admin.call('/tenants', { slug, name: slug, password }, 201)
  const user = env.browser(false, slug)
  const login = () => user.call('/auth/login', { name: 'admin', password })
  await login()
  return { user, login }
}
async function asGuest(env: Env, slug: string) {
  const guest = env.browser(true, slug)
  await guest.call('/auth/guest', {})
  return guest
}

test('真实问答在任务和完成事件保留所用版本，坐席与访客在快照和实时增量只见公开出处', async (t) => {
  const { admin, account, guest, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const agent = await account('agent')
  await operator.call(url, { ...original, publish: true }, 200, 'PUT')
  const live = await readPublished(operator)
  await operator.call(url, next, 200, 'PUT')
  const row = await readPublished(admin)
  assert.equal(row.liveRevision, live.liveRevision)
  assert.equal(row.content, next.content)
  assert.equal(row.live?.content, original.content)
  const first = await customerTurn(guest)
  const expected = { title: original.title, scope: 'tenant' }
  const result = resultFor(await operator.call('/state'), first)
  assert.deepEqual(result, {
    message: original.content,
    source: expected,
    documentId: id,
    documentEntityId: live.entityId,
    documentRevision: live.liveRevision,
  })
  function assertPublic(data: unknown) {
    const text = JSON.stringify(data)
    assert.doesNotMatch(text, /documentRevision|documentEntityId|liveRevision|耳机保修新规|耳机保修四年/)
    assert.ok(!text.includes(live.liveRevision!))
    assert.ok(!text.includes(live.entityId!))
  }
  for (const client of [guest, agent]) {
    await client.call('/knowledge', undefined, 403)
    await client.call('/knowledge/ontology', undefined, 403)
    await client.call('/knowledge/search', { query }, 403)
    const feed = await client.events()
    try {
      const snapshot = await feed.read()
      assert.equal(snapshot.type, 'snapshot')
      for (const state of [snapshot.data, await client.call('/state')]) {
        const visible = (state as State).sessions.find((s) => s.id === first)!.messages.at(-1)!
        assert.deepEqual(visible.source, expected)
        assert.equal(visible.text, original.content)
        assertPublic(state)
      }
      const latest = await customerTurn(guest)
      for (;;) {
        const patch = await feed.read()
        assertPublic(patch.data)
        if (patch.type !== 'patch') continue
        const reply = (patch.data as State).sessions.find((s) => s.id === latest)?.messages.at(-1)
        if (reply?.role !== 'assistant' || reply.streaming) continue
        assert.deepEqual(reply.source, expected)
        assert.equal(reply.text, original.content)
        break
      }
    } finally {
      await feed.cancel()
    }
  }
  await admin.call('/knowledge/tenant/publish', { items: [{ id, revision: row.revision }] })
  const changed = await readPublished(operator)
  assert.notEqual(changed.liveRevision, live.liveRevision)
  const second = await customerTurn(guest)
  await reopenWorkspace()
  const restored: State = await admin.call('/state')
  assert.deepEqual(resultFor(restored, first), result)
  assert.equal(resultFor(restored, second).message, next.content)
  assert.equal(resultFor(restored, second).documentRevision, changed.liveRevision)
  assert.deepEqual(await readPublished(admin), changed)
})

test('审核、同文及仅时效设置保持版本，四种发布字段改回、撤回重发或重建均不复用版本号', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const article = { ...original, sourceUpdatedAt: Date.now() - 180 * 86400000 }
  await admin.call(url, article, 200, 'PUT')
  const initial = await get(admin)
  assert.equal(initial.liveRevision, undefined)
  assert.equal((await star(admin))?.liveRevision, undefined)
  assert.deepEqual(await search(admin), [])
  await admin.call('/knowledge/tenant/publish', { items: [{ id, revision: initial.revision }] })
  const first = await readPublished(admin)
  assert.equal(first.entityId, initial.entityId)
  await admin.call(url + '/verify', { revision: first.revision })
  assert.equal((await readPublished(admin)).liveRevision, first.liveRevision)
  await admin.call(url, { ...article, publish: true }, 200, 'PUT')
  await admin.call(url, { ...original, publish: true, reviewAfterDays: 42 }, 200, 'PUT')
  assert.equal((await readPublished(admin)).liveRevision, first.liveRevision)
  await admin.call(url, { ...original, liveRevision: first.liveRevision, publish: true }, 400, 'PUT')
  await admin.call('/knowledge/import', { documents: [{ id, ...original, entityId: first.entityId }] }, 400)
  const seen = new Set([first.liveRevision])
  for (const change of [
    { title: next.title },
    { content: next.content },
    { category: '硬件售后' },
    { keywords: ['耳机保修', '质保期限'] },
  ]) {
    for (const value of [{ ...original, ...change }, original]) {
      await admin.call(url, { ...value, publish: true }, 200, 'PUT')
      const row = await readPublished(admin)
      assert.equal(row.entityId, first.entityId)
      assert.ok(!seen.has(row.liveRevision))
      seen.add(row.liveRevision)
    }
  }
  await admin.call(url + '/withdraw', {})
  assert.equal((await get(admin)).liveRevision, undefined)
  assert.equal((await star(admin))?.liveRevision, undefined)
  assert.deepEqual(await search(admin), [])
  await reopenWorkspace()
  const draft = await get(admin)
  await admin.call('/knowledge/tenant/publish', { items: [{ id, revision: draft.revision }] })
  const reactivated = await readPublished(admin)
  assert.equal(reactivated.entityId, first.entityId)
  assert.ok(!seen.has(reactivated.liveRevision))
  await admin.call(url, undefined, 200, 'DELETE')
  await admin.call(url, { ...original, publish: true }, 200, 'PUT')
  const rebuilt = await readPublished(admin)
  assert.notEqual(rebuilt.entityId, first.entityId)
  assert.notEqual(rebuilt.liveRevision, reactivated.liveRevision)
})

test('平台和两个企业的同名文章不互串，平台草稿不改变企业视图或已执行的回答', async (t) => {
  const env = await environment(t)
  const { admin } = env
  const { user: a } = await tenant(env, 'audio')
  const { user: b } = await tenant(env, 'parts')
  const guest = await asGuest(env, 'parts')
  await admin.call(shared, { ...original, publish: true }, 200, 'PUT')
  const originalVersion = await readPublished(admin, 'platform')
  await admin.call(
    '/knowledge/platform/documents/another',
    { title: '发票', content: '提供电子发票。', publish: true },
    200,
    'PUT',
  )
  const before = await list(b, 'platform')
  await admin.call(shared, next, 200, 'PUT')
  assert.deepEqual(await list(b, 'platform'), before)
  const publicRow = await readPublished(b, 'platform')
  assert.equal(publicRow.revision, undefined)
  assert.equal(publicRow.live, undefined)
  assert.equal(publicRow.liveRevision, originalVersion.liveRevision)
  assert.equal(publicRow.entityId, originalVersion.entityId)
  assert.equal(publicRow.content, original.content)
  assert.equal((await star(b, 'platform'))?.name, original.title)
  await a.call(shared, { ...original, publish: true }, 403, 'PUT')
  await a.call(url, { ...next, publish: true }, 200, 'PUT')
  const own = await readPublished(a)
  assert.notEqual(own.entityId, originalVersion.entityId)
  assert.notEqual(own.liveRevision, originalVersion.liveRevision)
  assert.deepEqual(await list(b), [])
  assert.deepEqual(await list(admin), [])
  const turn = await customerTurn(guest)
  const old = resultFor(await b.call('/state'), turn)
  assert.equal(old.documentRevision, originalVersion.liveRevision)
  assert.equal(old.source.scope, 'platform')
  const draft = await get(admin, 'platform')
  await admin.call('/knowledge/platform/publish', { items: [{ id, revision: draft.revision }] })
  const updated = await readPublished(a, 'platform')
  assert.notEqual(updated.liveRevision, originalVersion.liveRevision)
  assert.equal((await readPublished(b, 'platform')).liveRevision, updated.liveRevision)
  assert.deepEqual(resultFor(await b.call('/state'), turn), old)
  await admin.call(shared + '/withdraw', {})
  assert.equal(await star(b, 'platform'), undefined)
  assert.deepEqual(await search(b), [])
  await admin.call(shared, { ...original, publish: true }, 200, 'PUT')
  const restored = await readPublished(b, 'platform')
  assert.notEqual(restored.entityId, originalVersion.entityId)
  assert.notEqual(restored.liveRevision, originalVersion.liveRevision)
  assert.deepEqual(await readPublished(a), own)
})

test('旧库仅为当前已发布快照补版本，不替旧任务和事件猜测当时版本，重开后稳定', async (t) => {
  const env = await environment(t)
  const slug = 'legacy'
  const { user, login } = await tenant(env, slug)
  const guest = await asGuest(env, slug)
  await user.call(url, { ...original, publish: true }, 200, 'PUT')
  const first = await customerTurn(guest)
  await user.call(url, next, 200, 'PUT')
  const before = await get(user)
  const setEnabled = (enabled: boolean) => env.admin.call('/tenants/' + slug, { enabled }, 200, 'PATCH')
  await setEnabled(false)
  const dir = join(env.dir, 'tenants', slug)
  const db = new DatabaseSync(join(dir, 'tenant-knowledge.sqlite'))
  const studio = new DatabaseSync(join(dir, 'studio.sqlite'))
  try {
    // Model an installation from before liveRevision existed.
    db.exec(`DROP TRIGGER article_live_revision; ALTER TABLE articles DROP COLUMN liveRevision;`)
    studio.exec(`UPDATE jobs SET body=json_remove(body,'$.result.documentRevision');
    UPDATE events SET body=json_remove(body,'$.data.result.documentRevision')`)
  } finally {
    db.close()
    studio.close()
  }
  await setEnabled(true)
  await login()
  const current = await readPublished(user)
  assert.equal(current.revision, before.revision)
  assert.equal(current.entityId, before.entityId)
  assert.notEqual(current.liveRevision, before.liveRevision)
  assert.equal(current.live?.content, original.content)
  const old = resultFor(await user.call('/state'), first)
  assert.equal(old.documentRevision, undefined)
  assert.equal(old.documentEntityId, current.entityId)
  const second = await customerTurn(await asGuest(env, slug))
  await env.reopenWorkspace()
  await login()
  assert.deepEqual(await readPublished(user), current)
  const restored = await user.call('/state')
  assert.deepEqual(resultFor(restored, first), old)
  assert.equal(resultFor(restored, second).documentRevision, current.liveRevision)
  assert.equal(resultFor(restored, second).message, original.content)
})

test('生效版本仅在普通星图可见，外部标签处置指纹不被发布动作改变，失败发布回滚索引和版本', async (t) => {
  const { admin } = await environment(t)
  await admin.call(url, { ...original, publish: true }, 200, 'PUT')
  const old = await readPublished(admin)
  await admin.call(url, next, 200, 'PUT')
  await admin.call('/evidence/import', {
    run: 'A',
    rows: [{ sampleId: 'one', ontologyTags: '耳机保修新规', reply: '确认' }],
  })
  const mapping = async () => {
    const report = await admin.call('/evidence/ontology?run=A')
    const node: OntologyNode = report.nodes.find((n: OntologyNode) => n.id === old.entityId)
    assert.equal(node.name, next.title)
    assert.ok(!('liveRevision' in node))
    assert.match(node.revision!, /^[0-9a-f]{64}$/)
    return { node, group: report.groups[0], runRevision: report.runRevision }
  }
  const { node, group, runRevision } = await mapping()
  await admin.call('/evidence/ontology', {
    run: 'A',
    label: group.label,
    revision: group.revision,
    runRevision,
    action: 'confirm',
    nodeId: node.id,
    nodeRevision: node.revision,
  })
  const confirmed = await mapping()
  assert.equal(confirmed.group.status, 'confirmed')
  const draft = await get(admin)
  const approve = { id, revision: draft.revision }
  await admin.call(
    '/knowledge/tenant/publish',
    { items: [approve, { id: 'missing', revision: '0'.repeat(64) }] },
    409,
  )
  assert.deepEqual(await get(admin), draft)
  assert.equal((await readPublished(admin)).liveRevision, old.liveRevision)
  await admin.call('/knowledge/tenant/publish', { items: [approve] })
  assert.notEqual((await readPublished(admin)).liveRevision, old.liveRevision)
  assert.deepEqual(await mapping(), confirmed)
})
