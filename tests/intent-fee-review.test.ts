import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { fixture, orderId as a, other as b } from './connectorFixture.ts'
import { planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'

const accept = '费用已确认，请退款 ' + a
const withdraw = '麻烦帮我把订单 ' + a + ' 的扣费授权撤销一下，谢谢'
const objects = [
  '缴费',
  '自动缴费',
  '缴费服务',
  '缴费协议',
  '缴费权限',
  '续费',
  '连续包月',
  '服务费',
  '手续费扣款',
  '自动转账',
  '代缴费',
  '手续费缴纳',
  '扣款申请',
  '手续费申请',
  '代收协议',
  '付款方式',
]
const ambiguous = [
  '请帮我把订单 ' + a + ' 的缴费取消了',
  a + ' 的手续费麻烦取消一下吧',
  '请帮我把订单 ' + a + ' 的扣费取消了，订单不要动',
  '关于 ' + a + '，上次说的付款方式直接取消掉吧',
  '取消订单 ' + a + '，不对，取消的是缴费',
  '取消订单 ' + a + '。不对，只取消扣费',
  '取消订单 ' + a + ' 的缴费授权',
  '我需要取消一个扣款，订单号' + a,
  '请帮我把订单 ' + a + ' 的授，权，缴 费取消',
  '请取消 ' + a + ' 的缴费协议',
  '订单 ' + a + '，我只想取消续费',
]
const withdrawals = [
  withdraw,
  '你好，我要撤回订单 ' + a + ' 的手续费授权',
  '我要把订单 ' + a + ' 的扣费授权取消掉',
  '撤回订单 ' + a + ' 的手续费，授权',
  '请取消订单 ' + a + ' 的扣费授权，别的都不变',
  '麻烦帮我把订单 ' + a + ' 这笔的扣费授权取消一下吧',
  '我先撤回订单 ' + a + ' 的扣费授权，谢谢你啊',
  '请，取消订单 ' + a + ' 的，手续费授权',
  '请取消订单 ' + a + ' 的手，续费授，权',
  '订单 ' + a + ' 的扣费授权，请，取 消',
]
async function setup(t: TestContext) {
  const f = await fixture(t)
  const title = '上海门店退款手续费'
  const publish = (price: string) =>
    f.admin.call(
      '/knowledge/tenant/documents/fee',
      { title, content: title + '每笔' + price + '元。', keywords: ['退款', '手续费'], publish: true },
      200,
      'PUT',
    )
  await publish('五')
  const start = async () => {
    const v = await f.open()
    await v.send('上海门店退款 ' + a + ' 手续费多少？')
    assert.match(v.session().messages.at(-1)!.text, /五元/)
    await v.send(accept)
    assert.equal(v.current().status, 'waiting_approval')
    const check = () => f.admin.call(v.path() + '/fee-quote')
    return { ...v, check }
  }
  return { ...f, publish, start }
}

test('取消缴费、扣款申请或续订不能从宾语提取撤单业务，预览与正式规则一致', () => {
  const state = seed(false)
  for (const text of [
    ...ambiguous,
    ...objects.flatMap((o) => [
      a + ' 的' + o + '取消',
      '请帮我把订单 ' + a + ' 的' + o + '取消了',
      '取消' + o + ' ' + a,
    ]),
  ]) {
    const p = planTurn(state, 'mia', text)
    assert.deepEqual(
      p.flatMap((x) => x.calls.filter((c) => c.approval)),
      [],
      text,
    )
    assert.ok(!p.some((x) => x.intent.status === 'missing' && x.intent.risk === 'high'), text)
  }
})

test('纠正为缴费后关掉缺单号的撤单，单独补号、重启都不能变成撤单', async (t) => {
  const { open, traffic, env } = await fixture(t)
  for (const words of [
    ['我要取消缴费'],
    ['缴费取消'],
    ['我想取消自动缴费服务'],
    ['我只想取消扣款'],
    ['取消缴费协议'],
    ['请取消订单的付款'],
    ['取消订单', '刚才说的是支付'],
    ['取消订单', '我指的是付款'],
    ['取消订单', '刚才说的是缴费'],
    ['取消订单', '我不是让你取消缴费'],
    ['取消订单', '我只想取消续费'],
  ]) {
    const v = await open()
    for (const text of words) await v.send(text)
    await env.reopenWorkspace()
    await v.send(a)
    assert.deepEqual(
      v.jobs().filter((j) => j.capabilityId === 'order.cancel'),
      [],
      words.join(' → '),
    )
  }
  assert.equal(traffic.length, 0)
})

test('宾语指向付款而非订单时原退款不受影响，不能追加写任务', async (t) => {
  const { start, traffic } = await setup(t)
  for (const text of ambiguous) {
    const v = await start()
    const task = v.current()
    await v.send(text)
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => j.status === 'waiting_approval')
        .map((j) => j.id),
      [task.id],
      text,
    )
    assert.equal(task.attempts, 0)
  }
  assert.equal(traffic.length, 0)
})

test('费用授权撤回识别礼貌词、口语倒装和词内短停顿，旧链接不可批准', async (t) => {
  const { start, traffic, admin } = await setup(t)
  for (const text of withdrawals) {
    const v = await start()
    const task = v.current()
    await v.send(text)
    assert.equal(task.status, 'cancelled', text)
    assert.equal(v.jobs().length, 2, text)
    assert.equal(
      v.session().messages.findLast((m) => m.role === 'user')?.caseInfo?.feeClarification?.intentId,
      task.intentId,
      text,
    )
    assert.equal(task.attempts, 0)
    await admin.call(v.path() + '/approve', {}, 400)
  }
  assert.equal(traffic.length, 0)
})

test('不能删掉否定、条件、问号、第二单、数字中的停顿或反问来拼接授权', async (t) => {
  const { start, traffic } = await setup(t)
  const v = await start()
  const task = v.current()
  for (const text of [
    '请别帮我把订单 ' + a + ' 的扣费授权取消了',
    '如果我把订单 ' + a + ' 的扣费授权取消掉',
    '我没说要撤回订单 ' + a + ' 的费用授权',
    '怎么撤回订单 ' + a + ' 的手续费授权？',
    '请问能把订单 ' + a + ' 的扣费授权撤销一下吗',
    '撤回订单 SC2026，0518 的手续费授权',
    '撤回订单 SC2026 0518 的手续费授权',
    '麻烦帮我把订单 ' + a + ' 和 ' + b + ' 的扣费授权撤销一下',
    '撤回订单 ' + a + ' 的手续费授权，等一下，先不要撤',
  ]) {
    await v.send(text)
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => j.status === 'waiting_approval')
        .map((j) => j.id),
      [task.id],
      text,
    )
  }
  assert.equal(traffic.length, 0)
})

test('询价与真实撤单仍然可用，取消扣费后需重新明确说出订单操作', async (t) => {
  const { open, traffic } = await setup(t)
  for (const text of [
    '我授权你取消订单 ' + a,
    '帮我把订单 ' + a + ' 取消了',
    '请帮我取消订单 ' + a,
    '费用已确认，请取消订单 ' + a,
  ]) {
    const v = await open()
    await v.send('请取消这笔缴费')
    await v.send(text)
    assert.deepEqual(
      v
        .jobs()
        .filter((j) => j.status === 'waiting_approval')
        .map((j) => [j.capabilityId, j.input.orderId]),
      [['order.cancel', a]],
      text,
    )
  }
  const v = await open()
  await v.send('上海门店取消订单 ' + a + ' 手续费多少？')
  assert.ok(v.jobs().some((j) => j.capabilityId === 'knowledge.query'))
  assert.equal(traffic.length, 0)
})

test('旧库明确撤权时核价只返回撤回分类，确认与模拟仓库均零投递', async (t) => {
  const { start, traffic, env, guest, admin } = await setup(t)
  const v = await start()
  await v.send('营业时间')
  const m = v.session().messages.findLast((m) => m.role === 'user')!
  m.text = withdraw
  await env.reopenWorkspace()
  assert.equal((await guest.request(v.path() + '/fee-quote')).status, 403)
  const response = await admin.request(v.path() + '/fee-quote')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const data = await response.json()
  assert.equal(data.reason, 'withdrawn')
  assert.deepEqual(Object.keys(data).sort(), ['checkedAt', 'reason', 'valid'])
  assert.equal(data.valid, false)
  assert.equal((await v.approve()).status, 'failed')
  assert.equal(v.current().attempts, 0)
  assert.equal(traffic.length, 0)
})

test('核价不跨请求缓存，后续知识插问和反问不干扰，发布改价立即阻止', async (t) => {
  const { start, publish, traffic } = await setup(t)
  const v = await start()
  const valid = await v.check()
  assert.equal(valid.valid, true)
  for (let i = 0; i < 12; i++)
    await v.send(i % 2 ? '你们的营业时间' : '请问撤回订单 ' + a + ' 的费用授权会怎样？')
  const same = await v.check()
  assert.equal(same.valid, true)
  assert.deepEqual(same.ref, valid.ref)
  await publish('十五')
  const changed = await v.check()
  assert.equal(changed.valid, false)
  assert.equal(changed.reason, undefined)
  assert.equal(changed.ref, undefined)
  assert.equal((await v.approve()).status, 'failed')
  assert.equal(traffic.length, 0)
})

test('支付宾语的各种语序不能借上次查询的订单触发撤单，另一个订单照常可查', async (t) => {
  const { start, traffic } = await setup(t)
  const v = await start()
  const original = v.current()
  for (const phrase of [
    '请帮忙取消本次扣款，订单是 ' + a,
    '订单 ' + a + ' 的支付方式请取消',
    '我要取消的只是扣款，订单号' + a,
    '请取消 ' + a + ' 相关的扣款',
    '我只想取消一下扣款服务',
  ]) {
    await v.send('查订单 ' + a)
    await v.send(phrase)
    assert.equal(
      v.jobs().some((j) => j.capabilityId === 'order.cancel'),
      false,
      phrase,
    )
  }
  for (const text of [
    '请帮我把订单 ' + a + ' 的缴费取消了；查订单 ' + b,
    '请取消 ' + a + ' 相关的付款；查订单 ' + b,
    '查物流 ' + b + '。订单 ' + a + ' 的扣费授权请先不要撤回',
  ]) {
    await v.send(text)
    const answer = v.session().messages.at(-1)!.text
    assert.ok(answer.includes(a) && answer.includes(b) && answer.includes('未撤回'), answer)
    assert.equal(original.status, 'waiting_approval')
  }
  await v.send('撤回订单 ' + a + '。的手续费授权。；查物流 ' + b)
  assert.equal(original.status, 'cancelled')
  assert.ok(v.session().messages.at(-1)!.text.includes(b))
  assert.equal(traffic.length, 0)
})

test('因改价被阻止且没有生成写任务的旧申请不能遮蔽重提后的明确撤回', async (t) => {
  const { open, publish, env, admin, traffic } = await setup(t)
  const v = await open()
  const ask = '上海门店退款 ' + a + ' 手续费多少？'
  await v.send(ask)
  await publish('十五')
  await v.send(accept)
  assert.equal(v.session().intents.at(-1)?.status, 'blocked')
  assert.equal(v.current(), undefined)
  await v.send(ask)
  await v.send(accept)
  assert.equal(v.current().status, 'waiting_approval')
  await v.send('营业时间')
  v.session().messages.findLast((m) => m.role === 'user')!.text = '订单 ' + a + ' 的手续费授权请取消'
  await env.reopenWorkspace()
  assert.equal((await admin.call(v.path() + '/fee-quote')).valid, false)
  assert.equal((await v.approve()).status, 'failed')
  assert.equal(traffic.length, 0)
})

test('重启后的旧库按实际提交顺序判断同单歧义，等时与时钟回拨都保留先后关系', async (t) => {
  const { start, admin, env, traffic } = await setup(t)
  const now = Date.now
  for (const closeFirst of [true, false])
    for (const skew of [0, 30_000]) {
      const v = await start()
      await v.send('费用已确认，请取消订单 ' + a)
      const job = v.jobs().find((j) => j.capabilityId === 'order.cancel')!
      assert.equal(job.status, 'waiting_approval')
      const close = () => admin.call('/tasks/' + job.id + '/cancel', {})
      const record = async () => {
        await v.send('营业时间')
        v.session().messages.findLast((m) => m.role === 'user')!.text =
          '请撤销对订单 ' + a + ' 的手续费授权，谢谢'
      }
      const stamp = now()
      try {
        Date.now = () => stamp + skew
        if (closeFirst) await close()
        else await record()
        Date.now = () => stamp
        if (closeFirst) await record()
        else await close()
      } finally {
        Date.now = now
      }
      for (const persisted of [false, true]) {
        if (persisted) await env.reopenWorkspace()
        assert.equal((await v.check()).valid, !closeFirst, JSON.stringify({ closeFirst, skew, persisted }))
      }
      if (closeFirst) assert.equal((await v.approve()).status, 'failed')
    }
  assert.equal(traffic.length, 0)
})

test('异单长追问不能改绑原报价，核价后修改原始凭证立即失效', async (t) => {
  const { open, admin, traffic } = await setup(t)
  const v = await open()
  await v.send('上海门店退款 ' + a + ' 手续费多少？')
  const first = v.session().messages.find((m) => m.role === 'user')!
  await v.send('上海门店退款 ' + b + ' 手续费多少？')
  for (let i = 0; i < 16; i++) await v.send(i % 2 ? '那上海门店呢' : '那北京门店呢')
  assert.ok(v.session().intents.filter((i) => i.feeFollowUp).length >= 15)
  await v.send(accept)
  assert.equal(v.current().status, 'waiting_approval')
  const check = () => admin.call(v.path() + '/fee-quote')
  const valid = await check()
  assert.equal(valid.ref?.messageId, first.id)
  const old = first.text
  first.text = old.replace(a, b)
  assert.equal((await check()).valid, false)
  first.text = old
  assert.deepEqual((await check()).ref, valid.ref)
  v.session().messages.push({ ...first })
  assert.equal((await check()).valid, false)
  assert.equal(traffic.length, 0)
})

test('拒绝再次询问不能代替接受费用，明确确认后同一报价可以送审', async (t) => {
  const { open, admin, traffic } = await fixture(t)
  const title = '北京门店取消订单手续费'
  await admin.call(
    '/knowledge/tenant/documents/cancel-fee',
    { title, content: title + '每笔六元。', keywords: ['取消订单', '手续费'], publish: true },
    200,
    'PUT',
  )
  for (const text of ['把订单 ' + a + ' 本身取消，费用不用问了', '请取消订单 ' + a + '，手续费无需再问']) {
    const v = await open()
    await v.send('北京门店取消订单 ' + a + ' 手续费多少？')
    assert.match(v.session().messages.at(-1)!.text, /六元/)
    await v.send(text)
    assert.equal(
      v.jobs().some((j) => j.capabilityId === 'order.cancel'),
      false,
    )
    assert.match(v.session().messages.at(-1)!.text, /明确确认费用/)
    await v.send('确认同意手续费，取消订单 ' + a)
    const job = v.jobs().find((j) => j.capabilityId === 'order.cancel')!
    assert.equal(job.status, 'waiting_approval')
    assert.equal((await admin.call('/tasks/' + job.id + '/fee-quote')).valid, true)
  }
  assert.equal(traffic.length, 0)
})
