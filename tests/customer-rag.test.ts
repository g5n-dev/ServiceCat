import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { SearchExplanation, Match } from '../knowledge.ts'
import type { Ontology } from '../ontology.ts'
import { citedHistoryText, deliveryJob, toolAnswer } from '../server/taskReply.ts'
import { unconfirmedAnswer, type KnowledgeSearch } from '../server/knowledgeQuery.ts'
import { environment } from './httpFixture.ts'

const path = '/knowledge/tenant/documents/'
const graph = '/knowledge/ontology'
const refund = '退款在三个工作日内到账。'
const freight = '退货运费由商家承担。'
const query = '退款多久到账，退货运费谁承担？'
const answer = refund + '\n' + freight
async function setup(t: TestContext) {
  const { admin, guest, reopenWorkspace } = await environment(t)
  const publish = (id: string, title: string, content: string, keywords: string[]) =>
    admin.call(path + id, { title, keywords, content, publish: true }, 200, 'PUT')
  const explain = (query: string, answer?: string): Promise<SearchExplanation> =>
    admin.call('/knowledge/search', { query, answer, explain: true })
  const ask = async (text: string) => {
    const session = await guest.call('/sessions', {}, 201)
    await guest.call('/sessions/' + session.id + '/messages', { text })
    const state = await guest.call('/state')
    assert.doesNotMatch(
      JSON.stringify(state),
      /references|liveRevision|knowledgeRank|evidenceReview|documentEntityId/,
    )
    return state.sessions.find((s: { id: string }) => s.id === session.id).messages.at(-1)
  }
  await publish('refund', '退款到账时间', refund, ['退款多久到账'])
  const addFreight = () => publish('freight', '退货运费', freight, ['退货运费谁承担'])
  return { admin, explain, ask, publish, addFreight, reopenWorkspace }
}
test('两份已发布条款经人工实体关联，客服引用可定位，发送与历史复用须同时验证两个版本', async (t) => {
  const { admin, addFreight, ask, explain, reopenWorkspace } = await setup(t)
  await addFreight()
  const { tenant } = await admin.call('/knowledge')
  const entity = (id: string) => tenant.find((d: Match) => d.id === id).entityId
  const g: Ontology = await admin.call(graph + '/nodes', { type: 'policy', name: '退货规则' })
  const bridge = g.nodes.find((n) => n.name === '退货规则')!.id
  await admin.call(graph + '/edges', { from: entity('refund'), to: bridge, type: 'references' })
  await admin.call(graph + '/edges', { from: entity('freight'), to: bridge, type: 'appliesTo' })
  const result = await explain(query, answer)
  assert.equal(result.context?.covered, 2)
  assert.equal(result.evidence?.verdict, 'supported')
  assert.deepEqual(
    result.evidence.claims.map((c) => result.hits[c.evidence[0].hit].id),
    ['refund', 'freight'],
  )
  const link = result.hits.find((h) => h.id === 'freight')!.retrieval?.graph
  assert.equal(link?.via, '退货规则')
  assert.deepEqual(link.reverse, [false, true])
  assert.equal(link.seed, entity('refund'))
  assert.equal((await ask(query)).text, answer)
  const job = (await admin.call('/state')).tasks[0]
  assert.equal(job.result.references.length, 2)
  for (const [index, item] of job.result.references.entries()) {
    const hit = result.hits[index]
    assert.equal(item.entityId, hit.entityId)
    assert.equal(item.liveRevision, hit.liveRevision)
    assert.equal(job.result.message.slice(item.answerStart, item.answerEnd), hit.passage)
    assert.equal(item.start, hit.location!.start)
    assert.equal(item.end, hit.location!.end)
  }
  await reopenWorkspace()
  assert.deepEqual((await admin.call('/state')).tasks[0].result.references, job.result.references)
  const sources = result.hits.slice(0, 2)
  const search: KnowledgeSearch = Object.assign(() => sources, {
    resolve: () => ({
      hit: { ...sources[0], passage: answer },
      needsReview: false,
      semanticReview: false,
      sources,
    }),
  })
  assert.equal(deliveryJob(job, { search }), job)
  assert.equal(toolAnswer(deliveryJob({ ...job, template: refund }, { search })), answer)
  assert.equal(
    toolAnswer(deliveryJob({ ...job, result: { ...job.result, message: '已退款。' } }, { search })),
    unconfirmedAnswer,
  )
  assert.equal(toolAnswer(deliveryJob(job, {})), unconfirmedAnswer)
  sources[1] = { ...sources[1], liveRevision: 'changed' }
  assert.equal(toolAnswer(deliveryJob(job, { search })), unconfirmedAnswer)
  await admin.call(path + 'freight/withdraw', {})
  assert.notEqual((await explain(query, answer)).evidence?.verdict, 'supported')
  assert.equal((await ask(query)).text, unconfirmedAnswer)
})
test('问题覆盖与候选回复独立核验，不能略过第二问，不能把无关条件作为到账承诺', async (t) => {
  const { explain, ask, addFreight, publish } = await setup(t)
  const missing = await explain(query, refund)
  assert.deepEqual(
    missing.context?.topics.map((t) => t.status),
    ['covered', 'missing'],
  )
  assert.equal(missing.evidence?.verdict, 'review')
  assert.equal((await ask(query)).text, unconfirmedAnswer)
  await addFreight()
  const omitted = await explain(query, refund)
  assert.equal(omitted.context?.covered, 2)
  assert.equal(omitted.evidence?.reason, 'coverage')
  assert.equal(omitted.evidence?.supported, 1)
  const wrong = await explain(query, '退款在七个工作日内到账。' + freight)
  assert.equal(wrong.context?.covered, 2)
  assert.equal(wrong.evidence?.verdict, 'conflict')
  const unknown = await explain('退款多久到账，怎么预约上门取件？')
  assert.equal(unknown.context?.total, 2)
  assert.equal(unknown.context?.covered, 1)
  assert.equal(unknown.evidence?.verdict, 'review')
  await publish('refund2', '退款到账时间', '退款在七个工作日内到账。', ['退款多久到账'])
  assert.equal((await explain(query, answer)).evidence?.verdict, 'conflict')
  assert.equal((await ask(query)).text, unconfirmedAnswer)
})
test('企业编号作用于知识检索，订单号可剥离，产品不能串用，重叠规则必须复核', async (t) => {
  const { admin, explain, ask, publish } = await setup(t)
  const rule = (kind: string, name: string, prefix: string, digits: number) =>
    admin.call(graph + '/nodes', { type: 'concept', name, identifier: { kind, prefix, digits } })
  await rule('order', '渠道订单', 'BN-', 4)
  const order = 'BN-2050 退款多久到账'
  const r = await explain(order)
  assert.deepEqual(r.context?.entities, [{ name: '渠道订单', kind: 'order', ambiguous: false }])
  assert.equal(r.evidence?.verdict, 'supported')
  assert.doesNotMatch(JSON.stringify(r), /BN-2050/)
  const sensitive = await explain('退款多久到账', '渠道记录 BN-2050')
  assert.equal(sensitive.evidence?.claims[0].status, 'sensitive')
  assert.doesNotMatch(JSON.stringify(sensitive), /BN-2050/)
  assert.equal((await ask(order)).text, refund)
  await rule('product', '耳机型号', 'SX', 3)
  await publish('headphones', '耳机保修', 'SX300 耳机保修两年。', ['耳机保修'])
  const wrong = await explain('SX301 耳机保修多久')
  assert.equal(wrong.evidence?.reason, 'scope')
  assert.equal((await ask('SX301 耳机保修多久')).text, unconfirmedAnswer)
  assert.equal((await ask('SX300 耳机保修多久')).text, 'SX300 耳机保修两年。')
  await rule('product', '旧设备型号', 'BN-', 4)
  const ambiguous = await explain(order)
  assert.equal(ambiguous.evidence?.reason, 'ambiguous')
  assert.equal(ambiguous.context?.entities?.length, 2)
  assert.ok(ambiguous.context?.entities?.every((e) => e.ambiguous))
  assert.equal((await ask(order)).text, unconfirmedAnswer)
})

test('同轮两次独立查询，复用历史只剔除已撤回的那段，不影响原消息', async (t) => {
  const { admin, ask, addFreight, explain } = await setup(t)
  await addFreight()
  const first = '退款多久到账',
    last = '退货运费谁承担'
  await ask(first)
  await ask(last)
  const { tasks, sessions } = await admin.call('/state')
  const [b, a] = tasks
  const session = sessions.find((s: { id: string }) => s.id === b.sessionId)
  const msg = { ...session.messages.at(-1), text: answer }
  session.intents.push({ id: a.intentId, messageId: msg.turnId })
  a.sessionId = b.sessionId
  const hits = new Map([
    [first, (await explain(first)).hits],
    [last, (await explain(last)).hits],
  ])
  const read = () =>
    citedHistoryText(
      session,
      msg,
      { isCurrent: () => true, filterCopies: (t) => t },
      (id) => (id === a.intentId ? a : b),
      { search: (q) => hits.get(q) ?? [] },
    )
  assert.equal(read(), answer)
  hits.delete(first)
  assert.equal(read(), freight)
  assert.equal(msg.text, answer)
  hits.delete(last)
  assert.equal(read(), '')
})

test('租户自有业务名称可拆分两问，逐项核验不能把标题、其他业务或退款时限当作依据', async (t) => {
  const { admin, explain, ask, publish } = await setup(t)
  await publish('phone', 'SX300 手机保修', 'SX301 手机保修一年。', ['手机保修'])
  const mismatched = 'SX300 手机保修多久'
  assert.equal((await explain(mismatched)).evidence?.reason, 'scope')
  assert.equal((await ask(mismatched)).text, unconfirmedAnswer)
  await publish('vip', '会员手表保修', '非会员手表保修一年。', ['会员手表保修'])
  assert.equal((await explain('会员手表保修多久')).evidence?.reason, 'scope')
  assert.equal((await ask('会员手表保修多久')).text, unconfirmedAnswer)
  const renew = '会员续签需提交申请书。',
    replace = '异地补卡请到营业厅办理。'
  await publish('renew', '会员续签', renew, ['会员续签需要什么材料'])
  await publish('card', '异地补卡', replace, ['异地补卡在哪里办理'])
  for (const name of ['会员续签', '异地补卡']) await admin.call(graph + '/nodes', { type: 'process', name })
  const q = '会员续签需要什么材料？异地补卡在哪里办理？'
  const result = await explain(q)
  assert.deepEqual(
    result.context?.topics.map((x) => [x.label, x.status]),
    [
      ['会员续签', 'covered'],
      ['异地补卡', 'covered'],
    ],
  )
  assert.equal((await ask(q)).text, renew + '\n' + replace)
  await admin.call(path + 'card/withdraw', {})
  assert.equal((await ask(q)).text, unconfirmedAnswer)
  const method = '退款多久到账，退款原路退回吗'
  assert.equal((await explain(method)).context?.covered, 1)
  assert.equal((await ask(method)).text, unconfirmedAnswer)
  assert.ok(
    (await admin.call('/state')).tasks.every(
      (task: { capabilityId: string }) => task.capabilityId === 'knowledge.query',
    ),
  )
})

test('主动和被动运费条款互斥，文档内多型号不能把另一型号的保修期移给本机', async (t) => {
  const { explain, ask, publish, addFreight } = await setup(t)
  await addFreight()
  await publish('paid', '退货运费', '买家承担退货运费。', ['退货运费谁承担'])
  assert.equal((await explain(query)).evidence?.verdict, 'conflict')
  assert.equal((await ask(query)).text, unconfirmedAnswer)
  await publish('phone', '耳机保修', 'X12 已经停售。X13 保修一年。', ['X12 保修多久'])
  await publish('shipping', '发货安排', 'X12 下单后两天内发货。', ['X12 发货多久'])
  for (const q of ['X12 保修多久', 'X12 保修多久，X12 发货多久？']) {
    assert.equal((await explain(q)).evidence?.verdict, 'review')
    assert.equal((await ask(q)).text, unconfirmedAnswer)
  }
})
