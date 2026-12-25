import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Match } from '../knowledge.ts'
import { checkEvidence } from '../server/knowledgeEvidence.ts'

function hit(passage: string, headings: string[] = [], partial = false): Match {
  return {
    id: 'doc',
    title: '客服指南',
    scope: 'tenant',
    score: 10,
    passage,
    location: { headings, paragraph: 1, start: 0, end: passage.length, partial },
  }
}

test('证据 · 拆分完整句，保留条件与原文，按检索顺序给出零起点引用', () => {
  const answer = '耳机 X10 保修一年。办理换货时，须携带发票。'
  const hits = [hit('保修凭证为发票。办理换货时，须携带发票！'), hit('耳机 X10 保修一年。')]
  const result = checkEvidence(answer, hits)
  assert.deepEqual(result, {
    verdict: 'supported',
    supported: 2,
    total: 2,
    truncated: false,
    claims: [
      {
        text: '耳机 X10 保修一年。',
        status: 'supported',
        evidence: [{ hit: 1, quote: '耳机 X10 保修一年。', relation: 'supports' }],
      },
      {
        text: '办理换货时，须携带发票。',
        status: 'supported',
        evidence: [{ hit: 0, quote: '办理换货时，须携带发票！', relation: 'supports' }],
      },
    ],
  })
  const partial = checkEvidence(answer, hits.slice(1))
  assert.equal(partial.verdict, 'insufficient')
  assert.equal(partial.supported, 1)
  assert.equal(partial.total, 2)
})

test('证据 · 不能用数值相同、同义改写、删减条件、拆开多个来源冒充完整句', () => {
  const hits = [
    hit('耳机X10保修一年。仅限会员订单满99元免邮。退款预计需要3个工作日。'),
    hit('换货时需要原包装。'),
  ]
  for (const text of [
    '手机X10保修一年。',
    '耳机X100保修一年。',
    '耳机x10保修一年。',
    '耳机X10质保12个月。',
    '保修一年。',
    '订单满99元免邮。',
    '仅限会员订单满99元免运费。',
    '退款预计需要3天。',
    '退款需要3个工作日。',
    '换货时需要原包装，耳机X10保修一年。',
    '原包装。',
  ])
    assert.notEqual(checkEvidence(text, hits).verdict, 'supported', text)
  assert.equal(checkEvidence('耳机X10保修一年。', [hit('耳机X100保修两年。')]).verdict, 'insufficient')
})

test('证据 · 同商品的相反结论、金额或时长冲突覆盖首条直接命中，其他商品不干扰', () => {
  for (const [answer, opposite] of [
    ['耳机X10保修一年。', '耳机X10保修两年。'],
    ['会员支持换货。', '会员不支持换货。'],
    ['会员支持退款。', '会员不予退款。'],
    ['退款3天。', '退款3个工作日。'],
    ['退货运费由买家承担。', '退货运费由商家承担。'],
    ['退货运费由商家承担。', '买家承担退货运费。'],
    ['退货运费由商家承担。', '由客户支付退货运费。'],
    ['门店提供换货服务。', '门店暂不提供换货服务。'],
    ['Shipping is free.', 'Shipping is not free.'],
    ['会员允许退货。', '会员禁止退货。'],
    ['本店提供上门服务。', '本店不提供上门服务。'],
    ['会员需要出示凭证。', '会员无需出示凭证。'],
    ['服务费为2.5元。', '服务费为3.5元。'],
    ['优惠期截止2026年5月10日。', '优惠期截止2026年5月11日。'],
    ['活动截止2026-07-01。', '活动截止2026-07-12。'],
  ]) {
    const result = checkEvidence(answer, [hit(answer), hit(answer), hit(opposite)])
    assert.equal(result.verdict, 'conflict', answer)
    assert.equal(result.supported, 0)
    assert.deepEqual(result.claims[0].evidence, [
      { hit: 0, quote: answer, relation: 'supports' },
      { hit: 2, quote: opposite, relation: 'contradicts' },
    ])
    assert.equal(checkEvidence(opposite, [hit(answer)]).verdict, 'conflict', opposite)
  }
  const answer = '耳机X10保修一年。'
  assert.equal(checkEvidence(answer, [hit('耳机X100保修两年。'), hit(answer)]).verdict, 'supported')
})

test('证据 · 保留章节主体、附加条件，不凭标题或截断片段作证', () => {
  const answer = '耳机X10支持换货。'
  const scoped = hit(answer, ['售后服务', '耳机X10'])
  const wrong = hit('耳机X10不支持换货。', ['耳机X100'])
  assert.equal(checkEvidence(answer, [scoped, wrong]).verdict, 'supported')
  for (const source of [
    hit(answer, ['仅限会员']),
    hit(answer, ['X1']),
    hit(answer, ['X100']),
    hit('仅限会员。' + answer),
    hit(answer + '偏远地区除外。'),
    hit('仅限会员：\n' + answer),
    hit('…' + answer),
    { ...hit('另见公告。'), title: answer },
    { ...hit(answer), title: '耳机X100退换货规则' },
  ])
    assert.equal(checkEvidence(answer, [source]).verdict, 'insufficient', source.passage)
  const fragment = checkEvidence(answer, [hit(answer, [], true)])
  assert.equal(fragment.verdict, 'review')
  assert.equal(fragment.reason, 'partial')
  assert.equal(fragment.supported, 0)
})

test('证据 · 问句和残片不能证明肯定答复', () => {
  for (const raw of [
    '退款需要3天？',
    '是否支持退货。',
    '支持退货吗？',
    'Can I return this item?',
    '7天。',
    'X100',
    '…支持退货。',
  ]) {
    assert.equal(checkEvidence(raw, [hit(raw)]).verdict, 'insufficient', raw)
  }
  assert.equal(checkEvidence('退款需要3天。', [hit('退款需要3天？')]).verdict, 'insufficient')
  assert.equal(checkEvidence('  ', []).verdict, 'insufficient')
})

test('证据 · 政策不是执行回执，不能借相同原文确认为客户已办理', () => {
  for (const action of [
    '退款已原路返回。',
    '我已为您退款。',
    '申请已通过。',
    '您的订单已送达。',
    'Your order has been shipped.',
  ]) {
    const response = checkEvidence(action, [hit(action)])
    assert.equal(response.verdict, 'review')
    assert.deepEqual(response.claims, [{ text: action, status: 'action', evidence: [] }])
  }
  const policy = '已发货的订单不能取消。'
  assert.equal(checkEvidence(policy, [hit(policy)]).verdict, 'supported')
})

test('证据 · 含敏感数据的原文和引用都不进入检查输出，包含换行切分号码', () => {
  for (const secret of [
    '姓名：张三',
    '电话13812345678',
    '手机号１３８１２３４５６７８',
    '电话13812\n345678',
    '订单号 SC20260519',
    '验证码为893001',
    '地址为朝阳区建国路88号',
    'user@example.org',
  ]) {
    const text = secret + '。'
    const result = checkEvidence(text, [hit(text)])
    assert.equal(result.verdict, 'review', secret)
    assert.deepEqual(result.claims, [{ text: '', status: 'sensitive', evidence: [] }])
    assert.doesNotMatch(JSON.stringify(result), /13812|SC20260519|893001|建国路|example/)
    assert.equal(checkEvidence('会员支持换货。', [hit(text + '会员支持换货。')]).supported, 0)
  }
})

test('证据 · 外部复核条件和资源上限不能被前面的正确片段绕过', () => {
  const answer = '会员支持换货。'
  const hits = [hit(answer)]
  assert.equal(checkEvidence(answer, hits, true).verdict, 'review')
  for (const result of [
    checkEvidence(answer.repeat(100), hits),
    checkEvidence('问'.repeat(12001), hits),
    checkEvidence(answer, [...hits, hit('问'.repeat(32001))]),
    checkEvidence(
      answer,
      Array.from({ length: 33 }, () => hit(answer)),
    ),
    checkEvidence(answer, [...hits, hit('问。'.repeat(300))]),
    checkEvidence('单'.repeat(513), hits),
  ]) {
    assert.equal(result.verdict, 'review')
    assert.equal(result.truncated, true)
    assert.equal(result.reason, 'coverage')
    assert.ok(result.total <= 24)
    assert.ok(result.claims.every((c) => c.evidence.length <= 2))
  }
})

test('证据 · 完整段落包含例外时能逐句支持，摘掉例外后即使另有同文也须复核', () => {
  const general = '全场包邮。'
  const restricted = general + '偏远地区除外。'
  assert.equal(checkEvidence(restricted, [hit(restricted)]).verdict, 'supported')
  assert.equal(checkEvidence(general, [hit(restricted)]).verdict, 'insufficient')
  assert.equal(checkEvidence(general, [hit(general), hit(restricted)]).verdict, 'review')
})

test('证据 · 忽略已被企业明确覆盖的平台文档，其他相反命中仍有原始索引', () => {
  const answer = '音箱保修一年。'
  const other = '音箱保修两年。'
  const tenant = hit(answer)
  const superseded: Match = { ...hit(other), scope: 'platform' }
  const ignore = (source: Match) => source === superseded
  const rows = [superseded, tenant]
  const allowed = checkEvidence(answer, rows, false, ignore)
  assert.equal(allowed.verdict, 'supported')
  assert.equal(allowed.claims[0].evidence[0].hit, 1)
  assert.equal(checkEvidence(answer, [...rows, hit(other)], false, ignore).verdict, 'conflict')
})
