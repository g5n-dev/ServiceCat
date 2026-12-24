import assert from 'node:assert/strict'
import { test } from 'node:test'
import { questionPattern } from '../server/questionPattern.ts'

test('问法按完整请求分组，统一礼貌用语、标点、编号和大小写', () => {
  for (const text of [
    '您好，请帮我查一下订单 SC20260518！',
    '查询订单号：123456',
    '查询订单号 AGC-AAZBYT',
    '查看订单 ＡＢ－１２３４，谢谢。',
    '麻烦帮忙查订单 #X-910',
    '你好，查 下 订 单 SC 20260518',
  ])
    assert.equal(questionPattern(text), '查询订单', text)
  for (const text of [
    'Hello, please TRACK order ID A_99.',
    'Track order #7788',
    'Could you track order 150-234?',
  ])
    assert.equal(questionPattern(text), 'track order', text)
})

test('未识别产品和反向问题仍能区分，不能只按意图或公共前缀归并', () => {
  for (const text of [
    '雾松徽章如何激活',
    '可以退货吗',
    '不要取消订单',
    '没收到包裹',
    '更改收货地址',
    '申请发票',
    '重置密码',
    '请假如何申请',
    '路由器型号怎么查询',
  ])
    assert.equal(questionPattern('请问，' + text + '？'), text)
  for (const [a, b] of [
    ['订单怎么取消', '订单怎么查询'],
    ['查询订单', '取消订单'],
    ['取消订单', '不要取消订单'],
    ['7天内能退吗', '30天内能退吗'],
    ['Please refund', "Please don't refund"],
    ['track order', 'cancel order'],
    ['why is my order number missing', 'why is my order number invalid'],
    ['开票，https://example.org/details，不要寄出', '开票'],
    ['订单已收到', '订单未收到'],
    ['我想退款', '我想退款但不要退货'],
  ]) {
    assert.ok(questionPattern(a))
    assert.ok(questionPattern(b))
    assert.notEqual(questionPattern(a), questionPattern(b))
  }
  for (const suffix of ['查询订单', '不要查询订单'])
    assert.equal(questionPattern('货品'.repeat(50) + suffix), undefined)
  assert.equal(questionPattern('x'.repeat(12000)), undefined)
})

test('问题标签过滤编号、联系方式和敏感输入，问法没有附和或纯编号', () => {
  for (const text of [
    '如何开票，电话 +86 138 1111 1234',
    '如何开票，手机号 13812345678',
    '如何开票，alice.private+abc@EXAMPLE.org',
    '如何开票，客服@example.org',
    '如何开票，https://private.example.com/ticket?code=PRIVATE',
    '如何开票，edfe1531-dead-beef-aaaa-fecba1234512',
    '如何开票，幺三八零零零零零零零零',
    '如何开票，幺三八 六六六六 四五六七',
    '如何开票，ghjeaB-JHELWopK-dxaz',
    '如何开票，qtklexallphabetsandletters',
  ])
    assert.equal(questionPattern(text), '如何开发票', text)
  for (const text of [
    '我是客服，姓名：李小月',
    '住在白云路八号',
    '把地址改成浙江省杭州市西湖区',
    'my name is Alice Doe',
    '订单号 SC20260518',
    '手机号 13812345678',
    'SC20260518',
    'token=QWERTY',
    '邮箱 Alice @ example.org',
    'API_KEY: sk-secret',
    '谢谢您！',
    '好的。',
    'Uh huh',
    '你好',
    'ok',
    '👍',
    '...',
  ])
    assert.equal(questionPattern(text), undefined, text)
})

test('同一开票问句允许倒装，申请、下载、否定和抬头保留独立主题', () => {
  for (const text of ['如何开票', '发票怎么开', '怎么开发票', '发票如何开具'])
    assert.equal(questionPattern(text), '如何开发票')
  for (const text of ['如何申请发票', '怎么下载发票', '发票抬头怎么开', '不要开发票', '怎么开发票给公司'])
    assert.notEqual(questionPattern(text), '如何开发票')
})
