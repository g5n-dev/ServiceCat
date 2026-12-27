import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, good, orderId } from './connectorFixture.ts'
import { knowledgeService, library } from '../server/knowledge.ts'
import { openStore } from '../server/store.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveAnswer } from '../server/knowledgeQuery.ts'
import type { SearchExplanation } from '../knowledge.ts'

const phrase = '退款 ' + orderId + '，需要手续费吗？'
const question = '北京门店' + phrase
const scope = '北京门店'
function fee(label: string, amount: string) {
  const title = label + '退款手续费'
  return { title, content: title + '每笔' + amount + '元。', keywords: ['退款', '手续费', '退款需要手续费'] }
}

async function cases(t: Parameters<typeof fixture>[0]) {
  const ctx = await fixture(t)
  const { open, admin } = ctx
  const put = (id: string, row: ReturnType<typeof fee>, domain = 'tenant') =>
    admin.call('/knowledge/' + domain + '/documents/' + id, { ...row, publish: true }, 200, 'PUT')
  const search = async (query: string) => {
    const data: SearchExplanation = await admin.call('/knowledge/search', { query, explain: true })
    assert.deepEqual(await admin.call('/knowledge/search', { query }), data.hits, query)
    return data
  }
  async function ask(text: string) {
    const v = await open()
    await v.send(text)
    const message = v.session().messages.at(-1)!
    assert.deepEqual(
      v.jobs().map((j) => [j.capabilityId, j.status]),
      [['knowledge.query', 'completed']],
      text,
    )
    return { message, job: v.jobs()[0], v }
  }
  async function decline(text: string, why: 'scope' | 'conflict' = 'scope') {
    const { message, job } = await ask(text)
    assert.equal(message.source, undefined, text)
    assert.doesNotMatch(message.text, /元|会员价|免费|已撤回|审批/)
    assert.ok(!Object.hasOwn(job.result as object, 'documentRevision'))
    const z = await search(text)
    assert.deepEqual(z.hits, [], text)
    assert.equal(z.feeIssue, why, text)
    assert.equal(z.feeQuery, true)
  }
  return { ...ctx, put, search, ask, decline }
}

test('问价逐项核对业务、门店、渠道、型号和会员身份，关键词不能证明适用，重启、沙盒与分叉不串价', async (t) => {
  const { admin, env, put, ask, search, decline, traffic } = await cases(t)
  const standard = fee('', '三')
  await put('general', { ...standard, keywords: [...standard.keywords, '北京门店', '会员', '耳机'] })
  await decline(question)
  const catalog = [
    '北京门店',
    '北京门店会员',
    '会员',
    '非会员',
    '上海门店',
    '耳机',
    '蓝牙耳机',
    'X1耳机',
    '北京门店会员耳机',
    '线上',
    '华东地区',
  ]
  for (const [i, name] of catalog.entries()) await put('doc-' + i, fee(name, String(i + 1)))
  await env.reopenWorkspace()
  for (const [i, name] of catalog.entries()) {
    const text = name + phrase
    const { message, job } = await ask(text)
    const z = await search(text)
    assert.equal(z.feeQuery, true)
    assert.equal(z.feeIssue, undefined)
    assert.deepEqual(
      z.hits.map((h) => h.id),
      ['doc-' + i],
      text,
    )
    assert.equal(message.text, fee(name, String(i + 1)).content)
    assert.equal((job.result as { documentRevision: string }).documentRevision, z.hits[0].liveRevision)
    assert.deepEqual(message.source, { title: z.hits[0].title, scope: 'tenant' })
  }
  for (const name of [
    '北京',
    'X2耳机',
    'X11耳机',
    '上海门店会员',
    '华南地区',
    '试用会员',
    '黑金会员',
    '上海门店和北京门店',
    '北京朝阳店',
    '北京地区',
    '非北京门店',
    '我不是VIP会员',
    '不是金卡会员',
  ])
    await decline(name + phrase)
  for (const q of [
    '请问我在北京门店退款怎么收费？',
    '北京门店办理返款 ' + orderId + ' 手续费多少？',
    '北京门店退款，收不收费？',
  ]) {
    assert.equal((await ask(q)).message.text, fee(scope, '1').content, q)
  }
  const { v } = await ask(question)
  const x = await admin.call('/evaluations/branch', {
    sessionId: v.id,
    messageId: v.session().messages[0].id,
    inputs: [question, '上海门店' + phrase, '未开通会员' + phrase],
    sandbox: { tools: {} },
  })
  assert.deepEqual(x.original, x.branch[0])
  assert.match(x.original.reply, /每笔1元/)
  assert.match(x.branch[1].reply, /每笔5元/)
  assert.doesNotMatch(x.branch[2].reply, /元/)
  assert.equal(v.jobs().length, 1)
  assert.equal(traffic.length, 0)
  assert.equal((await search('其他问题')).feeQuery, undefined)
})

test('同范围跨库价格冲突须先于排序和截断，撤回冲突版本才可报价，等值金额不冲突', async (t) => {
  const { env, admin, ask, put, search, decline, traffic } = await cases(t)
  const equal = ['五', '5.00', '５', '5', '五', '五', '5', '五', '五', '五']
  for (const [i, rate] of equal.entries()) await put('doc-' + i, fee(scope, rate))
  assert.equal((await search(question)).hits.length, 5)
  const prior = await ask(question)
  await put('doc-9', fee(scope, '九'))
  await decline(question, 'conflict')
  await put('doc-9', fee(scope, '五'))
  const other = { ...fee(scope, '九'), keywords: [] }
  await put('remote', other, 'platform')
  await env.reopenWorkspace()
  await decline(question, 'conflict')
  await decline('北京门店退款是否收费？', 'conflict')
  assert.equal((await search(question)).pausedCount, 0)
  assert.deepEqual(prior.v.session().messages.at(-1), JSON.parse(JSON.stringify(prior.message)))
  await admin.call('/knowledge/platform/documents/remote/withdraw', {})
  assert.ok((await ask(question)).message.source)
  await put('remote', { ...other, content: '北京门店退款不收手续费。' }, 'platform')
  await decline(question, 'conflict')
  assert.equal(traffic.length, 0)
})

test('跨段冲突、排除条件、不同计费单位及同段多档不得任取一个值，标题或正文可单独证明范围', async (t) => {
  const { put, ask, decline } = await cases(t)
  const doc = fee(scope, '五')
  await put('terms', { ...doc, content: '退款手续费每笔五元。' })
  assert.equal((await ask(question)).message.text, '退款手续费每笔五元。')
  await put('terms', { ...doc, title: '退款手续费' })
  assert.equal((await ask(question)).message.text, doc.content)
  for (const content of [
    '北京门店退款手续费五元，上海门店退款手续费三元。',
    '仅上海门店退款手续费每笔五元。',
    '退款手续费五元，北京门店除外。',
    '退款手续费按交易额阶梯收取，最低五元。',
    '满一百元退款免收手续费。',
  ]) {
    await put('terms', { ...doc, content })
    await decline(question)
  }
  await put('terms', { ...doc, content: doc.content + '\n\n北京门店退款手续费每笔六元。' })
  await decline(question, 'conflict')
  await put('terms', doc)
  await put('percent', { ...doc, content: '北京门店退款手续费为５％。' })
  await decline(question, 'conflict')
})

test('陈述非 VIP、非会员、否定产品型号的询价不纠正原申请，明确撤回仍立即生效', async (t) => {
  const { open, traffic, response, put } = await cases(t)
  response.body = good
  await put('terms', fee('', '三'))
  for (const label of ['我不是VIP会员', '不是vip', '不是X1耳机', '不是金卡会员', '我不是会员']) {
    const v = await open()
    await v.send()
    await v.send(label + '退款需要手续费吗？')
    const answer = v.session().messages.at(-1)!
    assert.doesNotMatch(answer.text, /元|撤回|取消|已退款/, label)
    assert.equal(v.current().status, 'waiting_approval', label)
    assert.equal((await v.approve()).status, 'completed')
  }
  assert.equal(traffic.length, 5)
  const v = await open()
  await v.send()
  await v.send('撤回刚才的退款')
  assert.equal(v.current().status, 'cancelled')
  assert.equal(traffic.length, 5)
})

test('旧知识备注不能越过门店限定或冲突，草稿不影响答案，过期候选只出现在暂停说明中', async (t) => {
  const { env, admin, ask, decline, put, search } = await cases(t)
  await admin.call('/agents', { ...env.store.state.agents[0], knowledge: '北京门店退款手续费每笔八元。' })
  await decline('退款手续费')
  const day = 86400000
  await admin.call(
    '/knowledge/tenant/documents/local',
    {
      ...fee(scope, '六'),
      publish: true,
      reviewAfterDays: 1,
      pauseWhenDue: true,
      sourceUpdatedAt: Date.now() - 3 * day,
    },
    200,
    'PUT',
  )
  const paused = await search(question)
  assert.equal(paused.pausedCount, 1)
  assert.ok(!JSON.stringify(paused).includes('每笔六元'))
  await put('shared', fee(scope, '九'), 'platform')
  assert.equal((await ask(question)).message.source?.scope, 'platform')
  await admin.call(
    '/knowledge/platform/documents/shared',
    { ...fee(scope, '五'), publish: false },
    200,
    'PUT',
  )
  assert.match((await ask(question)).message.text, /九元/)
  // Republishing an unchanged body preserves its age. Verify the
  // actual live edition to reactivate the paused price.
  const { revision } = (await admin.call('/knowledge')).tenant.find((r: { id: string }) => r.id === 'local')
  await admin.call('/knowledge/tenant/documents/local/verify', { revision })
  await decline('北京门店退款手续费', 'conflict')
})

test('跨进程发布后旧回放快照失效，新一轮检测到冲突并拒绝此前的单一报价', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-scope-replay-'))
  const store = openStore(dir, false)
  const peer = library(dir, 'tenant')
  const platform = library(dir, 'platform')
  const service = knowledgeService(dir, platform, false, store)
  t.after(() => {
    service.close()
    platform.close()
    peer.close()
    store.close()
    rmSync(dir, { force: true, recursive: true })
  })
  peer.save([{ id: 'a', ...fee(scope, '三') }], true)
  const first = service.replayRead()
  assert.equal(resolveAnswer(first.search, question).hit?.id, 'a')
  peer.save([{ id: 'b', ...fee(scope, '七') }], true)
  assert.equal(first.current(), false)
  const second = service.replayRead()
  for (let i = 0; i < 3; i++) assert.equal(resolveAnswer(second.search, question).needsReview, true)
  peer.save([{ id: 'a', ...fee(scope, '七') }], true)
  assert.equal(second.current(), false)
  assert.equal(resolveAnswer(service.search, question).hit?.passage, fee(scope, '七').content)
})

test('省略业务名仍区分门店，英文问句、后置条件与型号小数点不能丢失，跨段排除条件不截断', async (t) => {
  const { put, decline, ask } = await cases(t)
  await put('bare', {
    title: '北京门店手续费',
    content: '北京门店手续费每笔五元。',
    keywords: ['手续费', '上海门店手续费'],
  })
  await decline('手续费多少？')
  await decline('上海门店手续费多少？')
  assert.equal((await ask('北京门店手续费多少？')).message.text, '北京门店手续费每笔五元。')
  await put('terms', fee(scope, '三'))
  for (const text of [
    '退款手续费多少？只问北京门店的。',
    '退款手续费是多少（北京门店）',
    '北京门店的退款手续费是多少钱？',
  ]) {
    assert.equal((await ask(text)).message.text, fee(scope, '三').content, text)
  }
  await decline('北京门店退款手续费，非会员。')
  await decline('北京门店退款手续费，我是会员。')
  await put('terms', fee('耳机2.0', '六'))
  await decline('耳机20退款手续费多少？')
  assert.equal((await ask('耳机２．０退款手续费多少？')).message.text, fee('耳机2.0', '六').content)
  await put('terms', {
    title: 'Beijing refund fee',
    content: 'Beijing refund fee is $9.',
    keywords: ['refund fee'],
  })
  assert.equal(
    (await ask('How much is the refund fee in Beijing?')).message.text,
    'Beijing refund fee is $9.',
  )
  await decline('What is the Shanghai refund fee?')
  for (const content of [
    '仅北京门店。\n\n退款手续费每笔六元。',
    '退款手续费每笔六元。\n\n北京门店除外。',
    '退款手续费每笔六元。' + ' '.repeat(700) + '仅限会员。',
  ]) {
    await put('terms', { ...fee('', '六'), content })
    await decline('退款手续费多少？')
  }
})

test('别名、币种和混合材料都能暴露矛盾，冲突不能被备注覆盖，明确否定条件只询价', async (t) => {
  const { env, admin, ask, put, decline, traffic } = await cases(t)
  await admin.call('/agents', { ...env.store.state.agents[0], knowledge: '退款手续费每笔一元。' })
  const general = fee('', '三')
  await put('main', general)
  await put('alternate', { title: '办理返款手续费', content: '办理返款手续费每笔九元。', keywords: [] })
  await decline('退款手续费多少？', 'conflict')
  await decline('办理返款手续费', 'conflict')
  for (const content of [
    '退款手续费每笔三美元。',
    '退款手续费每笔 $3。',
    '退款手续费每笔 3 USD。',
    '退款手续费每笔八元，取消订单手续费每笔五元。',
  ]) {
    await put('alternate', { ...general, content })
    await decline('退款手续费', 'conflict')
  }
  await put('alternate', { ...general, content: '退款手续费每笔八元，仅限下月。' })
  assert.equal((await ask('退款手续费多少？')).message.text, general.content)
  await decline('不办退款手续费多少？')
  await decline('仅退款不退货退款手续费多少？')
  assert.equal(traffic.length, 0)
})

test('没有完整费用问题时，不能按门店关键词从普通检索或备注中取出任一业务的报价', async (t) => {
  const { admin, env, put, search, open, traffic } = await cases(t)
  const title = '北京门店取消订单手续费'
  const content = title + '每笔九元。'
  await put('refund', fee(scope, '五'))
  await put('cancel', { title, content, keywords: ['北京门店', '取消订单', '手续费'] })
  assert.deepEqual((await search('北京门店的')).hits, [])
  await admin.call('/agents', { ...env.store.state.agents[0], knowledge: content })
  const orphan = await open()
  await orphan.send('北京门店的')
  assert.doesNotMatch(orphan.session().messages.at(-1)!.text, /元|撤回/)
  const v = await open()
  await v.send(phrase)
  await v.send('北京门店的')
  // Only the preceding fee question supplies the missing service.
  assert.equal(v.session().messages.at(-1)!.text, fee(scope, '五').content)
  assert.equal(v.session().messages.at(-1)!.source?.title, fee(scope, '五').title)
  await v.send('我是说北京门店的退款手续费')
  assert.equal(v.session().messages.at(-1)!.text, fee(scope, '五').content)
  await put('hours', { title: '北京门店营业时间', content: '北京门店上午九点开门。', keywords: ['北京门店'] })
  assert.deepEqual(
    (await search('北京门店的')).hits.map((hit) => hit.id),
    ['hours'],
  )
  assert.equal((await search(title)).hits[0].passage, content)
  assert.equal(traffic.length, 0)
})
