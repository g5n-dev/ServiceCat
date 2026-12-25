import assert from 'node:assert/strict'
import { test } from 'node:test'
import { customerContext } from '../server/customerContext.ts'
import { makeIndex } from '../server/knowledgeIndex.ts'
import { recallKnowledge } from '../server/knowledgeRecall.ts'

const warranty = 'X12 保修期限'
const shipping = 'X12 发货时间'
const query = warranty + '和' + shipping

function workspace() {
  const tenant = makeIndex('tenant')
  const platform = makeIndex('platform')
  function publish(id: string, title: string, content: string) {
    tenant.index(
      id,
      { id, title, content, keywords: [] },
      { publishedAt: 1, freshnessAt: 1, liveRevision: 'r1' },
    )
  }
  function inspect(text: string) {
    const check = { found: false }
    const { hits } = recallKnowledge(text, 2, check, tenant, platform)
    return { hits, paused: check.found }
  }
  const read = () => customerContext(query, inspect(query).hits, inspect)
  return { tenant, publish, inspect, read }
}

test('整问窗口被同名文档占满时，分问的第二条冲突证据必须参与核验', () => {
  const { publish, inspect, read, tenant } = workspace()
  publish('a', warranty, 'X12 保修期限为一年。')
  publish('b', warranty, 'X12 保修期限为两年。')
  publish('s', shipping, 'X12 付款后三天内发货。')
  for (let i = 0; i < 8; i++) publish('support' + i, query, 'X12 详情请联系人工客服。')
  const primary = inspect(query).hits
  assert.equal(primary.length, 5)
  assert.ok(primary.every((h) => h.id.startsWith('support')))
  assert.deepEqual(
    inspect(warranty)
      .hits.slice(0, 2)
      .map((h) => h.id),
    ['a', 'b'],
  )
  const { context, evidence, hits } = read()
  assert.equal(context.truncated, false)
  assert.equal(evidence.verdict, 'conflict')
  assert.equal(context.topics.find((t) => t.label === '保修')?.status, 'conflict')
  const claim = evidence.claims.find((c) => c.status === 'conflict')
  assert.ok(claim)
  assert.deepEqual(
    claim.evidence.map((row) => [row.relation, hits[row.hit].id, row.quote]),
    [
      ['supports', 'a', 'X12 保修期限为一年。'],
      ['contradicts', 'b', 'X12 保修期限为两年。'],
    ],
  )
  tenant.index('b')
  assert.equal(read().evidence.verdict, 'supported')
})

test('八条证据恰好完整时可组合，第九条竞争证据超出展示预算时必须转复核', () => {
  const { publish, inspect, read, tenant } = workspace()
  for (let i = 0; i < 4; i++) {
    publish('w' + i, warranty, 'X12 保修期限为一年。')
    publish('s' + i, shipping, 'X12 付款后三天内发货。')
  }
  const complete = read()
  assert.equal(complete.hits.length, 8)
  assert.equal(complete.context.truncated, false)
  assert.equal(complete.evidence.verdict, 'supported')
  publish('s4', shipping, 'X12 付款后七天内发货。')
  assert.ok(inspect(shipping).hits.some((h) => h.id === 's4'))
  const overflow = read()
  assert.equal(overflow.hits.length, 8)
  assert.ok(!overflow.hits.some((h) => h.id === 's4'))
  assert.equal(overflow.context.truncated, true)
  assert.equal(overflow.context.covered, 0)
  assert.equal(overflow.evidence.verdict, 'review')
  assert.equal(overflow.evidence.reason, 'coverage')
  tenant.index('s4')
  assert.equal(read().evidence.verdict, 'supported')
})

test('单库第六条精确同名政策即使未进入展示，也不能把前五条当成一致意见', () => {
  const { publish, inspect } = workspace()
  for (let i = 0; i < 6; i++)
    publish('duplicate' + i, warranty, i === 5 ? 'X12 保修期限为五年。' : 'X12 保修期限为一年。')
  const primary = inspect(warranty)
  assert.equal(primary.hits.length, 5)
  const result = customerContext(warranty, primary.hits, inspect)
  assert.equal(result.context.truncated, true)
  assert.equal(result.evidence.verdict, 'review')
})

test('一段中的发货天数不能填补另一句缺失的退款时限', () => {
  const { publish, inspect } = workspace()
  publish('returns', '退款多久到账', '退款仅支持原路退回。三天内发货。')
  publish('invoice', '如何开发票', '发票可在订单详情页申请。')
  const question = '退款多久到账，如何开发票'
  const { context, evidence } = customerContext(question, inspect(question).hits, inspect)
  assert.deepEqual(
    context.topics.map((t) => t.status),
    ['missing', 'covered'],
  )
  assert.equal(evidence.verdict, 'review')
})
