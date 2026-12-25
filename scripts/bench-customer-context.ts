// In-memory, fixed Chinese support questions. Compare a single leading
// document with the assembled answer on the very same primary search.
// No SQLite refresh, external providers, model latency or network included.
import assert from 'node:assert/strict'
import type { Match } from '../knowledge.ts'
import { customerContext } from '../server/customerContext.ts'
import { makeIndex } from '../server/knowledgeIndex.ts'
import { recallKnowledge } from '../server/knowledgeRecall.ts'

const articles: [string, string, string, string[]?][] = [
  ['returns', '退货期限', '退货期限为签收后七天。', ['几天内能退货']],
  ['freight', '退货运费', '退货运费由商家承担。', ['运费谁承担', '退货邮费谁出']],
  ['refund', '退款到账时间', '退款在三个工作日内到账。', ['退款多久到账']],
  ['ship', '发货时间', '付款后两天内发货。', ['多久发货']],
  ['delivery', '配送时效', '配送预计需要三天。', ['配送要几天']],
  ['invoice', '发票申请流程', '发票可在订单详情页申请。', ['如何开发票']],
  ['points', '积分有效期', '积分有效期为一年。'],
  ['hours', '营业时间', '门店营业时间为每日九点至十八点。'],
  ['exchange', '换货与质保', '换货期限为十四天。保修期为一年。', ['换货期限', '保修期']],
  ['a-policy', 'X12 保修期限', 'X12 保修期限为一年。'],
  ['b-policy', 'X12 保修期限', 'X12 保修期限为两年。'],
  ['x-shipping', 'X12 发货时间', 'X12 付款后三天内发货。'],
]
const answered: [string, string[]][] = [
  ['请问退货期限，运费谁承担？', ['returns', 'freight']],
  ['几天内能退货？另外退款多久到账？', ['returns', 'refund']],
  ['发票申请流程和积分有效期', ['invoice', 'points']],
  ['营业时间以及退货邮费谁出', ['hours', 'freight']],
  ['多久发货，配送要几天？', ['ship', 'delivery']],
  ['退货运费与退款到账时间', ['freight', 'refund']],
  ['发货时间、配送时效以及如何开发票', ['ship', 'delivery', 'invoice']],
  ['积分有效期，退货期限，退款到账时间', ['points', 'returns', 'refund']],
  ['退货期限、退货运费、退款到账时间以及发票申请流程', ['returns', 'freight', 'refund', 'invoice']],
  // Natural paraphrases may have too little lexical overlap in the full
  // question. The topic search can recover these with local semantic recall.
  ['积分什么时候清零，如何开发票？', ['points', 'invoice']],
  ['退货时限和退款到账时间', ['returns', 'refund']],
  // The same approved document can answer two distinct parts.
  ['换货期限和保修期', ['exchange']],
]
const missing = ['积分有效期和押金退还时限', '发票申请流程，手续费标准是什么？']
const conflict = ['X12 保修期限和X12 发货时间', 'X12 发货时间、X12 保修期限']
const cases = [
  ...answered.map(([query, expected]) => ({ query, expected, kind: 'answered' as const })),
  ...missing.map((query) => ({ query, expected: [], kind: 'missing' as const })),
  ...conflict.map((query) => ({ query, expected: [], kind: 'conflict' as const })),
]
const tenant = makeIndex('tenant'),
  platform = makeIndex('platform')
const now = Date.UTC(2026, 0, 1)
const live = { publishedAt: now, freshnessAt: now, liveRevision: 'published' }
const bodies = new Map<string, string>()
for (const [id, title, content, keywords = []] of articles) {
  tenant.index(id, { id, title, content, keywords }, live)
  bodies.set(id, content)
}
const distractors = 256
const nearby = [
  '退货单打印',
  '物流信息修改',
  '发票抬头变更',
  '积分账户绑定',
  '收件地址',
  '安装条件',
  '包装说明',
  '质检单下载',
]
for (let i = 0; i < distractors; i++) {
  const id = 'guide-' + i
  const title = nearby[i % nearby.length] + ' P' + (100 + i)
  const index = i % 3 === 0 ? platform : tenant
  index.index(id, { id, title, keywords: [], content: title + '指南见帮助中心。' }, live)
}
function inspect(query: string) {
  const check = { found: false }
  const { hits } = recallKnowledge(query, now, check, tenant, platform)
  return { hits, paused: check.found }
}
const covers = (expected: string[], hits: Match[]) =>
  expected.every((id) => hits.some((hit) => hit.scope === 'tenant' && hit.id === id))
const warmup = 6,
  batches = 30
const primaryUs: number[] = [],
  assemblyUs: number[] = [],
  totalUs: number[] = []
const coverage = { top1: 0, primaryPool: 0, assembled: 0 }
const blocked = { missing: 0, conflict: 0 }
for (let round = 0; round < warmup + batches; round++) {
  for (let i = 0; i < cases.length; i++) {
    const { query, expected, kind } = cases[(i + round) % cases.length]
    const start = performance.now()
    const primary = inspect(query)
    const split = performance.now()
    const result = customerContext(query, primary.hits, inspect, undefined, primary.paused)
    const end = performance.now()
    if (round >= warmup) {
      primaryUs.push((split - start) * 1000)
      assemblyUs.push((end - split) * 1000)
      totalUs.push((end - start) * 1000)
    }
    const { context, selected, evidence } = result
    assert.ok(result.multiple && !context.truncated && result.hits.length <= 8, query)
    if (kind === 'answered') {
      assert.equal(evidence.verdict, 'supported', query)
      assert.equal(context.covered, context.total, query)
      assert.ok(covers(expected, selected), query)
      assert.equal(selected.length, expected.length, query)
      for (const hit of selected) {
        assert.ok(hit.location && !hit.location.partial)
        assert.equal(bodies.get(hit.id)!.slice(hit.location.start, hit.location.end), hit.passage)
      }
      if (round === warmup) {
        coverage.top1 += Number(covers(expected, primary.hits.slice(0, 1)))
        coverage.primaryPool += Number(covers(expected, primary.hits))
        coverage.assembled++
      }
    } else {
      assert.equal(evidence.verdict, kind === 'conflict' ? 'conflict' : 'review', query)
      assert.ok(
        context.topics.some((topic) => topic.status === kind),
        query,
      )
      if (round === warmup) blocked[kind]++
    }
  }
}
function stats(values: number[]) {
  const sorted = values.sort((a, b) => a - b)
  const at = (q: number) => Number(sorted[Math.ceil(sorted.length * q) - 1].toFixed(3))
  return { p50: at(0.5), p95: at(0.95) }
}
console.log(
  JSON.stringify(
    {
      node: process.version,
      scope:
        'Synthetic local multi-question retrieval and evidence checks, identical primary search for both policies.',
      articles: articles.length,
      distractors,
      warmup,
      batches,
      queriesPerBatch: cases.length,
      expectedDocuments: { answerable: answered.length, ...coverage },
      blocked: {
        missing: { total: missing.length, blocked: blocked.missing },
        conflict: { total: conflict.length, blocked: blocked.conflict },
      },
      latencyUs: {
        primary: stats(primaryUs),
        assemblyIncludingTopicSearch: stats(assemblyUs),
        combined: stats(totalUs),
      },
    },
    null,
    2,
  ),
)
