import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './connectorFixture.ts'

async function setup(t: TestContext) {
  const f = await fixture(t)
  let n = 0
  const put = (scope: string, fee: number) => {
    const title = scope + '退款手续费'
    return f.admin.call(
      '/knowledge/tenant/documents/fee' + ++n,
      { title, content: title + '每笔' + fee + '元。', keywords: ['退款', '手续费'], publish: true },
      200,
      'PUT',
    )
  }
  const ask = async (...words: string[]) => {
    const v = await f.open()
    for (const text of words) await v.send(text)
    return v
  }
  return { ...f, put, ask }
}

test('先说商品再说门店，换店也不能丢掉原商品，缺条款或倒序同义冲突时不报价', async (t) => {
  const { put, ask, admin, traffic } = await setup(t)
  await put('上海门店', 4)
  await put('耳机北京门店', 40)
  const question = '耳机北京门店退款手续费多少？'
  const v = await ask(question)
  assert.match(v.session().messages.at(-1)!.text, /40元/)
  await v.send('那上海门店呢')
  assert.equal(v.session().messages.at(-1)!.source, undefined)
  assert.equal(v.session().intents.at(-1)?.feeFollowUp?.query, '上海门店耳机退款手续费')
  await put('耳机上海门店', 41)
  await v.send('上海门店呢')
  assert.match(v.session().messages.at(-1)!.text, /41元/)
  await put('上海门店耳机', 42)
  for (const query of ['耳机上海门店退款手续费', '上海门店耳机退款手续费']) {
    const result = await admin.call('/knowledge/search', { query, explain: true })
    assert.equal(result.feeIssue, 'conflict')
    assert.equal(result.hits.length, 0)
  }
  await v.send('上海门店呢')
  assert.equal(v.session().messages.at(-1)!.source, undefined)
  assert.equal(traffic.length, 0)
})

test('门店名称中的无、和、店中店不是排除或并列，地点、渠道、组合商品和会员逐项替换', async (t) => {
  const { put, ask, traffic } = await setup(t)
  const names = ['无锡门店', '呼和浩特门店', '苏州和悦店', '宁波店中店', '厦门体验店']
  const things = ['耳机盒', '手机壳', '平板电脑', '耳机X1', '耳机X10', '手机耳机套装']
  for (const [i, place] of names.entries()) await put(place + '线上耳机会员', i + 10)
  for (const [i, thing] of things.entries()) await put('厦门体验店线上' + thing + '会员', i + 20)
  const v = await ask('线上耳机会员退款手续费多少？')
  for (const [i, place] of names.entries()) {
    await v.send('那' + place + '呢')
    const intent = v.session().intents.at(-1)!
    assert.equal(intent.feeFollowUpText, '那' + place + '呢')
    assert.match(v.session().messages.at(-1)!.text, new RegExp(i + 10 + '元'), place)
  }
  for (const [i, thing] of things.entries()) {
    await v.send(thing + '呢')
    assert.match(v.session().messages.at(-1)!.text, new RegExp(i + 20 + '元'), thing)
  }
  assert.equal(traffic.length, 0)
})

test('错指门店、模糊替换和重复条件不应误报撤回、串价或编造报价', async (t) => {
  const { put, ask, traffic } = await setup(t)
  for (const word of [
    '北京门店',
    '上海门店',
    '耳机',
    '手机',
    '北京门店耳机',
    '这个门店',
    '本店',
    '另外一家店',
    '同一个地区',
  ])
    await put(word, 5)
  for (const word of [
    '不是这个门店',
    '这个门店',
    '还有哪家店',
    '那家门店',
    '本店',
    '另外一家店',
    '同一个地区',
    '上次那家店',
    '上海门店和北京门店',
    '耳机和手机',
    '不是耳机，是手机和耳机',
  ]) {
    const v = await ask('北京门店耳机退款手续费多少？', word)
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /已撤回|已取消|每笔/, word)
    assert.equal(v.session().intents.at(-1)?.feeFollowUp, undefined, word)
  }
  assert.equal(traffic.length, 0)
})

test('未识别商品夹在门店前时不借换店丢弃限定，仍能核对原价', async (t) => {
  const { put, ask, traffic } = await setup(t)
  await put('上海门店', 4)
  for (const prefix of ['咖啡杯', '行李箱', '数据线', '生鲜']) {
    await put(prefix + '北京门店', 30)
    const v = await ask(prefix + '北京门店退款手续费多少？')
    assert.match(v.session().messages.at(-1)!.text, /30元/)
    await v.send('那上海门店呢？')
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /每笔|已撤回/)
    assert.equal(v.session().messages.at(-1)!.source, undefined)
  }
  assert.equal(traffic.length, 0)
})

test('复合门店更正只替换门店，原商品和渠道保留，重启后仍查到两种词序的同价条款', async (t) => {
  const { env, put, ask, traffic } = await setup(t)
  await put('上海门店', 4)
  await put('杭州西湖旗舰店线上咖啡杯', 30)
  await put('咖啡杯上海门店线上', 42)
  for (const change of [
    '不是杭州西湖旗舰店，是上海门店',
    '是上海门店，不是杭州西湖旗舰店',
    '应该是上海门店',
    '更正一下，是上海门店',
    '上海门店呢',
  ]) {
    const v = await ask('线上咖啡杯杭州西湖旗舰店退款手续费是多少？')
    assert.match(v.session().messages.at(-1)!.text, /30元/)
    await env.reopenWorkspace()
    await v.send(change)
    assert.equal(v.session().intents.at(-1)?.feeFollowUp?.query, '上海门店线上咖啡杯退款手续费', change)
    assert.match(v.session().messages.at(-1)!.text, /42元/)
  }
  assert.equal(traffic.length, 0)
})

test('未知商品、地名品牌和错误型号不能靠换店得到通用价，纯地标门店仍能切换', async (t) => {
  const { put, ask, traffic } = await setup(t)
  await put('上海门店', 4)
  for (const name of [
    '北京烤鸭南京门店',
    '杭州龙井茶南京门店',
    '雨伞无锡店',
    '冲锋衣北京朝阳店',
    '口红合肥体验店',
    '数据线北京店',
    '手机壳杭州西湖旗舰店',
  ]) {
    await put(name, 37)
    const v = await ask(name + '退款手续费多少？')
    assert.match(v.session().messages.at(-1)!.text, /37元/, name)
    await v.send('上海门店呢？')
    assert.equal(v.session().messages.at(-1)!.source, undefined, name)
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /4元|已撤回/, name)
  }
  await put('深圳南山科技园店', 36)
  const v = await ask('深圳南山科技园店退款手续费多少？', '那上海门店呢')
  assert.match(v.session().messages.at(-1)!.text, /4元/)
  await put('北京门店耳机X1', 44)
  for (const word of ['不是这个型号', '不是上海门店，是北京门店', '不是这个门店，是那家店']) {
    const q = await ask('北京门店耳机X1退款手续费多少？', word)
    assert.doesNotMatch(q.session().messages.at(-1)!.text, /已撤回|每笔/, word)
  }
  assert.equal(traffic.length, 0)
})
