import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import type { SearchExplanation } from '../knowledge.ts'
import type { Ontology } from '../ontology.ts'
import type { State } from '../shared.ts'
import { environment } from './httpFixture.ts'
import { makeIndex } from '../server/knowledgeIndex.ts'
import { recallKnowledge } from '../server/knowledgeRecall.ts'
import { requiresSemanticReview, unconfirmedAnswer } from '../server/knowledgeQuery.ts'

const path = '/knowledge/tenant/documents/'
const service = '/knowledge/search'
const ontology = '/knowledge/ontology'
const doc = (title: string, content: string) => ({ title, content, publish: true, keywords: [] })
test('同一次查询的词法命中不再屏蔽更相关的语义证据，重复文档合并并保留两路名次', async (t) => {
  const { admin, guest } = await environment(t)
  const query = '登录口令忘了'
  await admin.call(path + 'manage', doc('登录口令管理', '可以更改提醒。'), 200, 'PUT')
  await admin.call(path + 'reset', doc('重置密码', '在设置页选择账户恢复。'), 200, 'PUT')
  const result: SearchExplanation = await admin.call(service, { query, explain: true })
  assert.deepEqual(
    result.hits.map((h) => h.id),
    ['reset', 'manage'],
  )
  assert.equal(result.hits[0].retrieval?.vector, 1)
  assert.equal(result.hits[1].retrieval?.lexical, 1)
  assert.equal(result.recall?.merged, 2)
  assert.deepEqual(result.hits, await admin.call(service, { query }))
  const session = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + session.id + '/messages', { text: query })
  const publicState = await guest.call('/state')
  assert.equal(publicState.sessions[0].messages.at(-1).text, '在设置页选择账户恢复。')
  assert.ok(!JSON.stringify(publicState).includes('knowledgeRank'))
  assert.equal((await admin.call('/state')).tasks[0].knowledgeRank.vector, 1)
  await admin.call(path + 'direct', doc(query, '原文命中优先。'), 200, 'PUT')
  const exact: SearchExplanation = await admin.call(service, { query, explain: true })
  assert.equal(exact.hits[0].id, 'direct')
  assert.equal(exact.hits[0].retrieval?.exact, true)
  assert.ok(exact.hits[0].retrieval?.vector)
  assert.ok(exact.hits[0].retrieval?.lexical)
  assert.equal(exact.hits.filter((h) => h.id === 'direct').length, 1)
})

test('人工同义词与引用链只选取线上版本，改图、撤回和到期即时改变检索与真实回复', async (t) => {
  const { admin, guest } = await environment(t)
  const query = '飞鸟通行卡'
  const content = '携带凭证到服务站换领。'
  await admin.call(path + 'a', doc('旧票置换指南', content), 200, 'PUT')
  const add = async (name: string) => {
    const g: Ontology = await admin.call(ontology + '/nodes', { type: 'concept', name })
    return g.nodes.find((n) => n.name === name)!.id
  }
  const x = await add(query),
    y = await add('换领票据')
  const article = (await admin.call('/knowledge')).tenant[0]
  const search = (): Promise<SearchExplanation> => admin.call(service, { query, explain: true })
  const before = await search()
  assert.deepEqual(before.hits, [])
  await admin.call(ontology + '/edges', { from: x, to: y, type: 'synonym' })
  await admin.call(ontology + '/edges', { from: y, to: article.entityId, type: 'references' })
  const current = await search()
  assert.notEqual(current.indexVersion, before.indexVersion)
  assert.equal(current.hits[0].passage, content)
  assert.equal(current.recall?.graph, 1)
  assert.deepEqual(current.hits[0].retrieval?.graph?.relations, ['synonym', 'references'])
  assert.ok(!current.semanticReview)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: query })
  assert.equal((await guest.call('/state')).sessions[0].messages.at(-1).text, content)
  await admin.call(path + 'a', { ...doc('旧票置换指南', '禁止对外的内部草稿'), publish: false }, 200, 'PUT')
  assert.equal((await search()).hits[0].passage, content)
  await admin.call(
    path + 'a',
    {
      ...doc('旧票置换指南', content),
      sourceUpdatedAt: Date.now() - 86400000 * 5,
      pauseWhenDue: true,
      reviewAfterDays: 1,
    },
    200,
    'PUT',
  )
  const paused = await search()
  assert.equal(paused.pausedCount, 1)
  assert.deepEqual(paused.hits, [])
  assert.ok(!JSON.stringify(paused).includes(content))
  await admin.call(path + 'a/withdraw', {})
  assert.deepEqual((await search()).hits, [])
  assert.equal((await search()).pausedCount, 0)
})

test('即使第六篇不同答案被展示上限截断，图谱歧义仍阻止自动答复', () => {
  const a = makeIndex('tenant'),
    b = makeIndex('platform')
  const ids = Array.from({ length: 6 }, (_, i) => 'id' + i)
  for (const [i, id] of ids.entries())
    a.index(
      id,
      { id, ...doc('办理规则', i === 5 ? '异地办理。' : '就近办理。') },
      { freshnessAt: 0, publishedAt: 0 },
    )
  const graph = {
    search: () => ids.map((entityId) => ({ entityId, anchor: '蓝鲸计划', relations: ['references'] })),
  }
  const { hits } = recallKnowledge('蓝鲸计划', 2, { found: false }, a, b, graph)
  assert.equal(hits.length, 5)
  assert.equal(hits[0].retrieval?.graph?.ambiguous, true)
  assert.equal(requiresSemanticReview(hits), true)
})

test('外部检索预览只在显式请求时外发，跨源去重、检查重排索引及降级，客户无法访问', async (t) => {
  const env = await environment(t)
  const calls: { path: string; body: { query: string; documents: string[] } }[] = []
  let corrupt = false
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const body = JSON.parse(raw)
    calls.push({ path: req.url!, body })
    res.setHeader('Content-Type', 'application/json')
    const a = { id: 'k', title: '交付规则', passage: '海运到港后通知收件人。' }
    const b = { id: 'b', title: '特殊货物', passage: '特别关注冷链。' }
    res.end(
      JSON.stringify(
        req.url === '/rank'
          ? {
              results: [
                { index: 1, relevance_score: 0.92 },
                { index: corrupt ? 1 : 0, relevance_score: 0.2 },
              ],
            }
          : { hits: req.url === '/a' ? [a, b] : [a] },
      ),
    )
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const base = 'http://127.0.0.1:' + addr.port
  writeFileSync(
    join(env.dir, 'knowledge-providers.json'),
    JSON.stringify({ providers: ['a', 'b'].map((name) => ({ name, kind: 'http', url: base + '/' + name })) }),
  )
  writeFileSync(
    join(env.dir, 'knowledge-rerank.json'),
    JSON.stringify({ model: 'rank', url: base + '/rank' }),
  )
  await env.reopenWorkspace()
  const request = { query: '交付规则 13812345678', explain: true, external: true }
  await env.guest.call(service, request, 403)
  await env.admin.call(service, { ...request, external: false })
  assert.equal(calls.length, 0)
  const data: SearchExplanation = await env.admin.call(service, request)
  assert.equal(calls.length, 3)
  assert.ok(!JSON.stringify(calls).includes('13812345678'))
  assert.equal(data.external?.hits.length, 2)
  assert.equal(data.external?.hits[0].title, '特殊货物')
  assert.equal(data.external?.rerank, 'remote')
  corrupt = true
  const alt: SearchExplanation = await env.admin.call(service, request)
  assert.equal(alt.external?.rerank, 'fallback')
  assert.equal(alt.external?.hits[0].title, '交付规则')
  assert.equal(alt.external?.hits[0].relevance, undefined)
})

test('近邻不同答案在显示前检查，即使正文排在显示范围外', () => {
  const t = makeIndex('tenant'),
    p = makeIndex('platform')
  for (let i = 0; i < 7; i++)
    t.index(
      'entity' + i,
      {
        id: 'a' + i,
        title: i === 6 ? '密码找回' : '重置密码',
        keywords: [],
        content: i === 6 ? '不同流程。' : '核对短信。',
      },
      { publishedAt: 0, freshnessAt: 0 },
    )
  const { hits } = recallKnowledge('登录口令忘了', 1, { found: false }, t, p)
  assert.equal(hits.length, 5)
  assert.ok(hits.every((h) => h.passage === '核对短信。'))
  assert.equal(requiresSemanticReview(hits), true)
})

test('精确标题保留型号，通用规则不能抢走型号专属的答复', () => {
  const tenant = makeIndex('tenant')
  const platform = makeIndex('platform')
  const publication = { publishedAt: 0, freshnessAt: 0 }
  tenant.index('specific', { id: 'a', ...doc('X100耳机保修', 'X100 耳机保修两年。') }, publication)
  platform.index('general', { id: 'b', ...doc('耳机保修', '耳机保修一年。') }, publication)
  const { hits } = recallKnowledge('X100 耳机保修多久', 1, { found: false }, tenant, platform)
  assert.equal(hits[0].id, 'a')
  assert.equal(hits[0].retrieval?.exact, true)
  assert.ok(!hits[1].retrieval?.exact)
})

test('强词法候选挤满窗口仍保留精确标题或关键词，撤回后不会残留', () => {
  const tenant = makeIndex('tenant')
  const platform = makeIndex('platform')
  const publication = { publishedAt: 0, freshnessAt: 0 }
  for (let i = 0; i < 10; i++)
    tenant.index(
      'x' + i,
      { id: 'x' + i, ...doc('耳机保修' + i, '耳机保修一年。'), keywords: ['耳机'] },
      publication,
    )
  for (const article of [
    doc('耳机保修', '两年。'),
    { ...doc('质保政策', '两年。'), keywords: ['耳机保修'] },
  ]) {
    tenant.index('exact', { id: 'exact', ...article }, publication)
    const result = recallKnowledge('耳机保修', 1, { found: false }, tenant, platform, undefined, true)
    assert.equal(result.hits[0].id, 'exact')
    assert.equal(result.hits[0].retrieval?.exact, true)
    assert.equal(result.recall?.lexical, 8)
    tenant.index('exact')
    assert.notEqual(recallKnowledge('耳机保修', 1, { found: false }, tenant, platform).hits[0].id, 'exact')
  }
})

test('第九条语义候选不同仍转核实，纯副本、已暂停或已撤回的候选不制造冲突', () => {
  const tenant = makeIndex('tenant')
  const platform = makeIndex('platform')
  const publication = { publishedAt: 0, freshnessAt: 0 }
  for (let i = 0; i < 8; i++)
    tenant.index('x' + i, { id: 'x' + i, ...doc('重置密码', '核对短信。') }, publication)
  const review = () =>
    requiresSemanticReview(recallKnowledge('登录口令忘了', 86400001, { found: false }, tenant, platform).hits)
  tenant.index('x9', { id: 'x9', ...doc('密码找回', '核对短信。') }, publication)
  assert.equal(review(), false)
  const other = { id: 'x9', ...doc('密码找回', '不同流程。') }
  tenant.index('x9', other, publication)
  assert.equal(review(), true)
  tenant.index('x9', { ...other, pauseWhenDue: true, reviewAfterDays: 1 }, publication)
  assert.equal(review(), false)
  tenant.index('x9')
  assert.equal(review(), false)
})

test('外部召回与重排只收到允许的单问，候选回复、企业订单、冲突编号和多问留在本地', async (t) => {
  const env = await environment(t)
  const query = '音箱保修多久'
  const candidate = '内部候选回复 CANDIDATE_PRIVATE。'
  const remote = { id: 'warranty', title: '音箱保修', passage: '音箱保修两年。' }
  const calls: { path: string; body: unknown }[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    calls.push({ path: req.url!, body: JSON.parse(raw) })
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify(
        req.url === '/rank' ? { results: [{ index: 0, relevance_score: 0.98 }] } : { hits: [remote] },
      ),
    )
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const base = 'http://127.0.0.1:' + addr.port
  writeFileSync(
    join(env.dir, 'knowledge-providers.json'),
    JSON.stringify({
      providers: [{ kind: 'http', name: 'permitted', url: base + '/search', limit: 2 }],
    }),
  )
  writeFileSync(
    join(env.dir, 'knowledge-rerank.json'),
    JSON.stringify({
      model: 'rank',
      url: base + '/rank',
      timeoutMs: 2500,
      live: { sources: ['permitted'], minScore: 0.8, margin: 0.1 },
    }),
  )
  await env.reopenWorkspace()
  const explain = (text: string): Promise<SearchExplanation> =>
    env.admin.call(service, { query: text, answer: candidate, explain: true, external: true })
  async function ask(text: string) {
    const { id } = await env.guest.call('/sessions', {}, 201)
    await env.guest.call('/sessions/' + id + '/messages', { text })
    const state: State = await env.admin.call('/state')
    const job = state.tasks.find((t) => t.sessionId === id && t.capabilityId === 'knowledge.query')
    assert.equal(job?.status, 'completed')
    assert.equal(job?.input.text, text)
    return state.sessions.find((s) => s.id === id)?.messages.at(-1)?.text
  }
  // Prove both preview and delivery can reach the real adapters first.
  const allowed = [
    { path: '/search', body: { query, limit: 2 } },
    {
      path: '/rank',
      body: { model: 'rank', query, top_n: 1, documents: [remote.title + '\n' + remote.passage] },
    },
  ]
  assert.equal((await explain(query)).external?.rerank, 'remote')
  assert.deepEqual(calls.splice(0), allowed)
  assert.equal(await ask(query), remote.passage)
  assert.deepEqual(calls.splice(0), allowed)
  const add = (kind: string, name: string) =>
    env.admin.call(ontology + '/nodes', {
      type: 'concept',
      name,
      identifier: { kind, prefix: 'BN-', digits: 4 },
    })
  const privateQuery = 'BN-2050 ' + query
  await add('order', '商城编号')
  const order = await explain(privateQuery)
  assert.equal(order.context?.entities?.[0]?.kind, 'order')
  assert.equal(order.external, undefined)
  assert.equal(await ask(privateQuery), unconfirmedAnswer)
  assert.deepEqual(calls, [])
  await add('product', '设备编号')
  const ambiguous = await explain(privateQuery)
  assert.equal(ambiguous.context?.entities?.length, 2)
  assert.ok(ambiguous.context?.entities?.every((e) => e.ambiguous))
  assert.equal(ambiguous.external, undefined)
  assert.equal(await ask(privateQuery), unconfirmedAnswer)
  const multiple = await explain(query + '，退款几天到账？')
  assert.equal(multiple.context?.total, 2)
  assert.equal(multiple.external, undefined)
  assert.deepEqual(calls, [])
})
