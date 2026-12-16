import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scanDifferences } from '../knowledgeDifferences.ts'
import type { Article, DocumentEntry, LibraryView, KnowledgeScope } from '../knowledge.ts'

const article = (id: string, content: string, title = '耳机保修'): DocumentEntry => ({
  title,
  id,
  content,
  keywords: [],
  updatedAt: 123456,
  publishedAt: 123456,
  entityId: 'e-' + id,
  liveRevision: 'v-' + id,
  modified: false,
})
function scan(tenant: DocumentEntry[], platform: DocumentEntry[] = [], scope: KnowledgeScope = 'tenant') {
  const view: LibraryView = { tenant, platform, tokenActive: false, canManagePlatform: true }
  const gen = scanDifferences(view, scope)
  let step = gen.next()
  while (!step.done) step = gen.next()
  return step.value
}

test('仅用已生效版本，同名跨库按字段对照，不能混入独立草稿、异题和其他库内部差异', () => {
  const live: Article = { id: 'faq', title: '耳机保修', content: '耳机保修一年。', keywords: [] }
  const draft = { ...article('faq', '请勿暴露草稿：保修三年。', '新标题'), modified: true, live }
  const current = article('faq', '耳机质保２年。')
  const alone = [article('a', '退款7天。', '退款'), article('b', '退款14天。', '退款')]
  const missing = { ...draft, live: undefined }
  const tenant = [
    draft,
    { ...article('draft', '保修六年'), publishedAt: undefined },
    article('other', '手机保修三年。', '手机保修'),
    missing,
  ]
  const platform = [current, ...alone]
  const result = scan(tenant, platform)
  assert.equal(result.length, 1)
  const group = result[0]
  assert.equal(group.field, '保修')
  assert.equal(group.kind, '月数')
  assert.deepEqual(
    group.items.map((x) => [x.scope, x.amount]),
    [
      ['tenant', '一年'],
      ['platform', '２年'],
    ],
  )
  assert.doesNotMatch(JSON.stringify(result), /草稿|新标题/)
  assert.equal(scan(tenant, platform, 'platform').length, 2)
  assert.equal(scan([draft], []).length, 0)
})

test('同一主题的工作日、日历日及月份各自比较，等值换算、不同条件和单篇多档不制造冲突', () => {
  for (const [a, b] of [
    ['保修一年', '质保12个月'],
    ['保修２周', '保修三百三十六小时'],
    ['保修一周', '保修７天'],
    ['退款3个工作日', '退款2天'],
    ['退款30天', '退款1个月'],
    ['手续费10元', '手续费10.00元'],
    ['保修30天', '退货7天'],
    ['发货三天，发货五天', '发货7天'],
    ['保修1-3年', '保修4年'],
    ['编号X100元', '保修20元'],
    ['2025年修订', '2026年修订'],
    ['金额1,000元', '金额900元'],
  ])
    assert.equal(scan([article('a', a), article('b', b)]).length, 0, a)
})

test('多项数值独立成组，引用原话不改写，全角括号和中文数值可读', () => {
  const a = '这款产品保修３年。手续费为５．５％；到账需两个工作日。运费，10元。'
  const b = '这款产品保修2年。手续费为0.50%；到账需五个工作日。运费，３元。'
  const result = scan([article('a', a, '【政策】'), article('b', b, '【政策】')])
  assert.deepEqual(
    result.map((x) => x.items.map((y) => y.amount)),
    [
      ['３年', '2年'],
      ['５．５％', '0.50%'],
      ['两个工作日', '五个工作日'],
      ['10元', '３元'],
    ],
  )
  for (const group of result)
    for (const x of group.items) assert.equal(x.before + x.amount + x.after, x.doc.content)
})

test('大量同标题版本按字段聚合，保留每份来源一次，扫描可在文档之间中止', () => {
  const tenant = Array.from({ length: 3000 }, (_, i) =>
    article(String(i), i % 2 ? '保修三年。保修三年。' : '质保两年。'),
  )
  const result = scan(tenant)
  assert.equal(result.length, 1)
  assert.equal(result[0].items.length, tenant.length)
  const run = scanDifferences(
    { tenant, platform: [], canManagePlatform: false, tokenActive: false },
    'tenant',
  )
  assert.equal(run.next().done, false)
  assert.equal(run.return([]).done, true)
})

test('仅归一有明确对象的保修类标题，同型全角、大小写和期限写法可跨库对照，原文及顺序不变', () => {
  const a = article('a', '星岸 Ｘ１ 耳机保修期为１年。', '星岸 Ｘ１ 耳机保修期')
  const b = article('b', '质保两年。', '星岸 x1 耳机质保')
  const c = article('c', '星岸 X1 耳机保修３年。', '星岸 X1 耳机保修')
  const equal = article('d', '质保期限：12个月。', '星岸 x1 耳机质保期限')
  assert.deepEqual(scan([a], [equal]), [])
  const groups = scan([a, b], [c, equal])
  assert.equal(groups.length, 1)
  const [group] = groups
  assert.deepEqual([group.title, group.field, group.kind], [a.title, '保修', '月数'])
  assert.deepEqual(
    group.items.map((x) => [x.id, x.amount, x.doc.title]),
    [
      [a.id, '１年', a.title],
      [b.id, '两年', b.title],
      [c.id, '３年', c.title],
      [equal.id, '12个月', equal.title],
    ],
  )
  for (const item of group.items) assert.equal(item.before + item.amount + item.after, item.doc.content)
  assert.deepEqual(
    scan([a, b], [c, equal], 'platform')[0].items.map((x) => x.id),
    ['c', 'd', 'a', 'b'],
  )
})

test('不能把泛化标题、产品型号、组件、会员层级和保修以外的字段合并', () => {
  for (const [a, b] of [
    ['保修', '质保期'],
    ['产品质保', '产品保修期'],
    ['耳机保修', '耳机 X1 质保'],
    ['耳机 X1 保修', '耳机 X1 Pro 质保期'],
    ['耳机 X1 保修', '耳机 X10 保修期'],
    ['耳机 X1 保修', '耳机 X1 电池保修'],
    ['手机保修', '耳机质保'],
    ['耳机会员保修', '耳机非会员质保'],
    ['耳机保修范围', '耳机质保'],
    ['耳机保修费', '耳机质保'],
    ['耳机延长保修', '耳机质保'],
  ])
    assert.deepEqual(scan([article('a', '保修一年。', a), article('b', '质保两年。', b)]), [], a + ' / ' + b)
  assert.deepEqual(
    scan([article('a', '押金10元。', '耳机质保'), article('b', '押金15元。', '耳机保修期')]),
    [],
  )
})

test('同主题只在适用条件一致时提示，不把地域、身份、时点、例外、型号和优惠门槛混算', () => {
  for (const [a, b] of [
    ['会员保修一年。', '非会员保修两年。'],
    ['金卡会员，保修一年。', '普通会员，质保两年。'],
    ['上海地区保修两年。', '北京地区保修三年。'],
    ['保修一年（仅限大陆地区）。', '保修两年（仅限港澳地区）。'],
    ['保修一年，非会员除外。', '保修两年。'],
    ['自激活之日起保修一年。', '自签收之日起质保两年。'],
    ['保修一年，自购买之日起算。', '保修两年，自签收之日起算。'],
    ['若完成登记，保修两年。', '保修一年。'],
    ['不含人为损坏，保修一年。', '保修两年，含人为损坏。'],
    ['满100元，保修两年。', '满200元，保修三年。'],
    ['会员运费10元。', '非会员运费15元。'],
    ['X1 标准版保修一年。', 'X1 Pro 保修两年。'],
    ['耳机保修一年。', '充电仓质保两年。'],
    ['耳机保修一年。', '耳机保修两年内可换新。'],
  ])
    assert.deepEqual(scan([article('a', a), article('b', b)]), [], a + ' / ' + b)
})

test('相同条件独立分组，单篇多档仍跳过，不让相邻字段的差异互相遮蔽', () => {
  const a = article('a', '会员保修一年。')
  const b = article('b', '非会员质保一年。')
  const both = article('both', '会员保修三年。非会员保修一年。')
  const platform = [article('c', '非会员保修两年。'), article('d', '会员质保期为三年。')]
  const groups = scan([a, b, both], platform)
  assert.deepEqual(
    groups.map((g) => g.items.map((item) => item.id)),
    [
      ['a', 'd'],
      ['b', 'c'],
    ],
  )
  assert.equal(new Set(groups.map((g) => g.key)).size, 2)
  const terms = scan([article('e', '保修一年，退货7天。'), article('f', '质保两年，退货14天。')])
  assert.deepEqual(
    terms.map((g) => g.field),
    ['保修', '退货'],
  )
  const same = scan([
    article('g', '自签收日起保修1年，非会员除外。'),
    article('h', '自签收日起质保期为2年，非会员除外。'),
  ])
  assert.equal(same.length, 1)
})

test('同句并列字段仍保留前后限制，金额门槛不是收费金额，长句缺少完整边界不猜测', () => {
  for (const [a, b] of [
    ['会员，保修一年，退货7天。', '非会员，保修两年，退货14天。'],
    ['保修一年，退货7天，会员除外。', '保修两年，退货14天，普通用户除外。'],
    ['满100元，运费10元。', '满200元，运费5元。'],
    ['上海地区' + '附加条件'.repeat(80) + '保修一年。', '北京地区' + '附加条件'.repeat(80) + '保修两年。'],
  ])
    assert.deepEqual(scan([article('a', a), article('b', b)]), [], a)
  const offers = scan([
    article('a', '满100元，运费10元。', '运费'),
    article('b', '满100元，运费5元。', '运费'),
  ])
  assert.deepEqual(
    offers.map((g) => g.items.map((i) => i.amount)),
    [['10元', '5元']],
  )
})

test('产品标题允许正文省略指代，保留条件及发布快照，不把引用片段写入导航键', () => {
  const draft = {
    ...article('tenant', '草稿内容保修十年。', '无关草稿'),
    modified: true,
    live: article('tenant', '本产品保修期限为一年。', '耳机质保时长'),
  }
  const expected = article('platform', '两年质保。', '耳机保修')
  const [group] = scan([draft], [expected])
  assert.ok(group)
  assert.deepEqual(
    group.items.map((i) => i.amount),
    ['一年', '两年'],
  )
  assert.doesNotMatch(JSON.stringify(group), /草稿/)
  const member = scan([article('a', '金卡会员，耳机保修一年。'), article('b', '金卡会员质保两年。')])
  assert.equal(member.length, 1)
  assert.doesNotMatch(member[0].key, /金卡会员/)
  assert.ok(member[0].items.every((i) => !('context' in i)))
})
