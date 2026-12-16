import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import type { DocumentEntry, KnowledgeScope, PausedMatch, SearchExplanation } from '../knowledge.ts'
import type { State } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const id = 'warranty'
const query = '耳机保修多久'
const entry = '/knowledge/tenant/documents/' + id
const platform = '/knowledge/platform/documents/' + id
const route = '/knowledge/search'
const day = 86400000
const item = {
  title: '耳机保修',
  content: '耳机保修四十八个月。',
  keywords: ['耳机保修'],
  category: '权益条款',
}
const due = () => ({
  ...item,
  sourceUpdatedAt: Date.now() - 11 * day,
  reviewAfterDays: 5,
  pauseWhenDue: true,
})
const list = async (client: Client, scope: KnowledgeScope = 'tenant'): Promise<DocumentEntry[]> =>
  (await client.call('/knowledge'))[scope]
const row = async (client: Client, scope: KnowledgeScope = 'tenant') =>
  (await list(client, scope)).find((r) => r.id === id)!
const explain = async (client: Client): Promise<SearchExplanation> => {
  const start = Date.now()
  const result = await client.call(route, { query, explain: true })
  assert.equal(Array.isArray(result), false)
  assert.ok(
    Number.isSafeInteger(result.evaluatedAt) &&
      result.evaluatedAt >= start &&
      result.evaluatedAt <= Date.now(),
  )
  assert.deepEqual(await client.call(route, { query }), result.hits)
  return result
}
const paused = (row: DocumentEntry, scope: KnowledgeScope = 'tenant'): PausedMatch => ({
  id,
  scope,
  entityId: row.entityId,
  liveRevision: row.liveRevision,
  title: (row.live ?? row).title,
  freshnessAt: row.freshnessAt!,
  reviewAfterDays: 5,
  freshnessDays: 11,
})
async function ask(guest: Client, sessionId: string) {
  await guest.call('/sessions/' + sessionId + '/messages', { text: query })
  return messages(await guest.call('/state'), sessionId).at(-1)!
}
function messages(state: State, id: string) {
  return state.sessions.find((s) => s.id === id)!.messages.filter((m) => m.role === 'assistant')
}

test('同编号企业文章到期只回退至平台，核验后恢复，历史回答及版本归属在重启后保持不变', async (t) => {
  const { admin, guest, account, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const source = due()
  const fallback = { ...item, title: '平台耳机保修', content: '耳机保修十八个月。' }
  await admin.call(platform, { ...fallback, publish: true }, 200, 'PUT')
  await operator.call(entry, { ...source, pauseWhenDue: false, publish: true }, 200, 'PUT')
  const before = await row(admin)
  const other = await row(admin, 'platform')
  const first = await explain(operator)
  assert.equal(first.pausedCount, 0)
  assert.equal(first.hits[0].scope, 'tenant')
  assert.ok(first.hits[0].freshnessPenalty! > 0)
  const session = await guest.call('/sessions', {}, 201)
  const original = await ask(guest, session.id)
  assert.equal(original.text, source.content)
  await operator.call(entry, { ...source, revision: before.revision }, 200, 'PUT')
  const draft = await row(operator)
  assert.equal(draft.modified, true)
  assert.equal(draft.pauseWhenDue, true)
  assert.ok(!draft.live?.pauseWhenDue)
  assert.deepEqual((await explain(admin)).hits, first.hits)
  await operator.call('/knowledge/tenant/publish', { items: [{ id, revision: draft.revision }] })
  const active = await row(operator)
  assert.equal(active.liveRevision, before.liveRevision)
  const result = await explain(operator)
  assert.equal(result.pausedCount, 1)
  assert.deepEqual(result.paused, [paused(active)])
  assert.equal(result.hits.length, 1)
  assert.equal(result.hits[0].entityId, other.entityId)
  assert.ok(!JSON.stringify(result).includes(source.content))
  const reply = await ask(guest, session.id)
  assert.equal(reply.text, fallback.content)
  assert.deepEqual(reply.source, { scope: 'platform', title: fallback.title })
  await reopenWorkspace()
  assert.deepEqual((await explain(admin)).paused, result.paused)
  await operator.call(entry + '/verify', { revision: before.revision }, 409)
  assert.equal((await explain(operator)).pausedCount, 1)
  const { verifiedAt } = await operator.call(entry + '/verify', { revision: active.revision })
  const restored = await explain(operator)
  assert.equal(restored.pausedCount, 0)
  assert.deepEqual(restored.paused, [])
  assert.equal(restored.hits[0].entityId, active.entityId)
  assert.equal(restored.hits[0].freshnessAt, verifiedAt)
  const latest = await ask(guest, session.id)
  assert.equal(latest.text, source.content)
  assert.deepEqual(latest.source, original.source)
  await reopenWorkspace()
  assert.deepEqual((await explain(admin)).hits, restored.hits)
  const client = await guest.call('/state')
  assert.deepEqual(messages(client, session.id).slice(-3), [original, reply, latest])
  assert.doesNotMatch(
    JSON.stringify(client),
    /pausedCount|pauseWhenDue|documentRevision|verifiedAt|freshnessAt/,
  )
  const data: State = await admin.call('/state')
  const jobs = data.tasks.filter((j) => j.sessionId === session.id && j.capabilityId === 'knowledge.query')
  assert.equal(jobs.length, 3)
  for (const [answer, doc] of [
    [original, before],
    [reply, other],
    [latest, active],
  ] as const) {
    const input = data.sessions
      .find((s) => s.id === session.id)!
      .messages.find((m) => m.id === answer.id)!.turnId
    const intent = data.sessions.find((s) => s.id === session.id)!.intents.find((i) => i.messageId === input)!
    const result = jobs.find((j) => j.intentId === intent.id)!.result as Record<string, unknown>
    assert.equal(result.documentEntityId, doc.entityId)
    assert.equal(result.documentRevision, doc.liveRevision)
  }
})

test('解释检索必须主动开启，未设置暂停仍返回旧数组，客户与坐席不可读取说明', async (t) => {
  const { admin, guest, account, browser } = await environment(t)
  const data = { ...item, sourceUpdatedAt: Date.now() - 100 * day, publish: true }
  await admin.call(entry, data, 200, 'PUT')
  const plain = await admin.call(route, { query })
  assert.ok(Array.isArray(plain) && plain[0].freshnessPenalty > 0)
  assert.deepEqual(await admin.call(route, { query, explain: false }), plain)
  const view = await explain(admin)
  assert.deepEqual(view.hits, plain)
  assert.deepEqual(view.paused, [])
  assert.equal(view.pausedCount, 0)
  await browser().call(route, { query, explain: true }, 401)
  for (const actor of [guest, await account('agent')]) {
    await actor.call(route, { query, explain: true }, 403)
    await actor.call(route, { query }, 403)
  }
  for (const bad of [null, 0, 'true', {}]) {
    await admin.call(entry, { ...data, pauseWhenDue: bad }, 400, 'PUT')
    await admin.call(route, { query, explain: bad }, 400)
  }
  assert.deepEqual(await admin.call(route, { query }), plain)
})

test('同名平台文章暂停期间只能解释已发布版本，企业独立命中、不可代核验或读取其他企业正文', async (t) => {
  const { admin, browser, account } = await environment(t)
  const source = { ...due(), title: '平台耳机保修' }
  await admin.call(platform, { ...source, publish: true }, 200, 'PUT')
  const active = await row(admin, 'platform')
  async function company(slug: string) {
    const password = credential()
    await admin.call('/tenants', { slug, password, name: slug }, 201)
    const local = browser(false, slug)
    await local.call('/auth/login', { name: 'admin', password })
    return local
  }
  const a = await company('audio')
  const b = await company('parts')
  await a.call(
    entry,
    { ...item, title: '甲店耳机保修', content: '耳机保修三十个月。', publish: true },
    200,
    'PUT',
  )
  await admin.call(
    platform,
    { ...source, content: '未发布的售后答复', title: '平台草稿标题', pauseWhenDue: false },
    200,
    'PUT',
  )
  const proposed = await row(admin, 'platform')
  assert.equal(proposed.live?.pauseWhenDue, true)
  const own = await explain(a)
  assert.equal(own.hits.length, 1)
  assert.equal(own.hits[0].scope, 'tenant')
  assert.deepEqual(own.paused, [paused(active, 'platform')])
  const view = await explain(b)
  assert.deepEqual(view.hits, [])
  assert.deepEqual(view.paused, own.paused)
  assert.equal(view.pausedCount, 1)
  assert.doesNotMatch(JSON.stringify(view), /四十八个月|三十个月|甲店|平台草稿标题|未发布的售后答复|权益条款/)
  const guest = browser(true, 'parts')
  await guest.call('/auth/guest', {})
  const session = await guest.call('/sessions', {}, 201)
  const fallback = await ask(guest, session.id)
  assert.equal(fallback.source, undefined)
  assert.doesNotMatch(
    JSON.stringify(await guest.call('/state')),
    /四十八个月|三十个月|平台耳机|甲店|平台草稿标题|未发布的售后答复|pauseWhenDue|pausedCount|freshnessAt|liveRevision/,
  )
  await b.call(platform + '/verify', { revision: proposed.revision }, 403)
  await (await account('operator')).call(platform + '/verify', { revision: proposed.revision }, 403)
  await admin.call(platform + '/verify', { revision: proposed.revision }, 409)
  assert.deepEqual((await explain(b)).paused, view.paused)
  await admin.call(platform, source, 200, 'PUT')
  await admin.call(platform + '/verify', { revision: (await row(admin, 'platform')).revision })
  assert.equal((await explain(b)).pausedCount, 0)
  const recovered = await ask(guest, session.id)
  assert.equal(recovered.text, source.content)
  assert.equal(recovered.source?.scope, 'platform')
  assert.equal((await explain(a)).hits[0].scope, 'tenant')
})

test('本机企业接口拉取策略只进草稿，旧版导入保留暂停和周期，审核回滚后显式 false 方可取消', async (t) => {
  const { admin, account, reopenWorkspace } = await environment(t)
  const op = await account('operator')
  const source = due()
  const other = { id: 'opening', title: '营业时间', keywords: ['营业时间'], content: '门店八时营业。' }
  let calls = 0
  const server = createServer((_req, res) => {
    calls++
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ documents: [{ id, ...source }, other] }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  })
  const pull = { url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/articles' }
  const denied = { error: '没有此操作的权限' }
  assert.deepEqual(await op.call('/knowledge/pull', pull, 403), denied)
  assert.deepEqual(await op.call('/knowledge/token', {}, 403), denied)
  assert.deepEqual(await op.call('/knowledge/token', undefined, 403, 'DELETE'), denied)
  assert.equal((await admin.call('/knowledge')).tokenActive, false)
  assert.equal(calls, 0)
  assert.deepEqual(await admin.call('/knowledge/pull', pull), { drafts: 2 })
  assert.equal(calls, 1)
  const draft = await row(admin)
  assert.equal(draft.pauseWhenDue, true)
  assert.equal(draft.publishedAt, undefined)
  const initial = await explain(op)
  assert.deepEqual(initial.hits, [])
  assert.equal(initial.pausedCount, 0)
  // Older integrations omit both fields. They cannot silently re-enable a paused policy.
  const upload = (value: object) =>
    op.call('/knowledge/import', {
      documents: [{ ...item, id, sourceUpdatedAt: source.sourceUpdatedAt, ...value }],
    })
  await upload({})
  const drafts = await list(admin)
  const preserved = await row(admin)
  assert.equal(preserved.pauseWhenDue, true)
  assert.equal(preserved.reviewAfterDays, 5)
  const approve = '/knowledge/tenant/publish'
  const articles = [preserved, drafts.find((r) => r.id === other.id)!]
  const items = articles.map(({ id, revision }) => ({ id, revision }))
  await op.call(approve, { items: [items[0], { ...items[1], revision: '0'.repeat(64) }] }, 409)
  assert.ok((await list(admin)).every((doc) => !doc.publishedAt))
  assert.equal((await explain(admin)).pausedCount, 0)
  await op.call(approve, { items })
  const published = await row(admin)
  assert.deepEqual((await explain(op)).paused, [paused(published)])
  await reopenWorkspace()
  await upload({})
  assert.equal((await row(op)).modified, false)
  assert.deepEqual((await explain(op)).paused, [paused(published)])
  await upload({ pauseWhenDue: false, reviewAfterDays: 5 })
  const unpause = await row(admin)
  assert.equal(unpause.modified, true)
  assert.equal(unpause.pauseWhenDue, undefined)
  assert.equal(unpause.live?.pauseWhenDue, true)
  assert.equal((await explain(op)).pausedCount, 1)
  await op.call(approve, { items: [{ id, revision: unpause.revision }] })
  const resumed = await explain(op)
  assert.equal(resumed.pausedCount, 0)
  assert.equal(resumed.hits.length, 1)
  assert.equal(resumed.hits[0].passage, item.content)
  assert.equal(resumed.hits[0].freshnessPenalty, 4)
  assert.equal(resumed.hits[0].verifiedAt, undefined)
})

test('没有其他匹配时，暂停文章不能诱发知识路由，复核后预览和客户会话同步恢复', async (t) => {
  const { admin, guest } = await environment(t)
  const text = '星海徽章'
  const source = { ...due(), title: text, keywords: [text], content: '星海徽章可在积分中心领取。' }
  await admin.call(entry, { ...source, publish: true }, 200, 'PUT')
  const preview = async () => (await admin.call('/preview', { agentId: 'mia', text })).intent.type
  const send = async () => {
    const session = await guest.call('/sessions', {}, 201)
    await guest.call('/sessions/' + session.id + '/messages', { text })
    return messages(await guest.call('/state'), session.id).at(-1)!
  }
  const blocked = await admin.call(route, { query: text, explain: true })
  assert.equal(blocked.pausedCount, 1)
  assert.deepEqual(blocked.hits, [])
  assert.equal(await preview(), 'unknown')
  const response = await send()
  assert.equal(response.source, undefined)
  assert.ok(!response.text.includes(source.content))
  assert.equal((await admin.call('/state')).tasks.length, 0)
  await admin.call(entry + '/verify', { revision: (await row(admin)).revision })
  assert.equal(await preview(), 'knowledge.query')
  const reply = await send()
  assert.equal(reply.text, source.content)
  assert.deepEqual(reply.source, { title: text, scope: 'tenant' })
})
