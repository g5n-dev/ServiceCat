import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planEvaluation } from '../server/evaluationContext.ts'
import { hasUnclearOrderDigits, orderReference } from '../server/orderReference.ts'
import { environment } from './httpFixture.ts'

const first = 'SC20260518'
const second = 'SC20260519'

async function voice(env: Awaited<ReturnType<typeof environment>>) {
  const { id } = await env.guest.call('/sessions', { channel: 'voice' }, 201)
  const send = (text: string) => env.guest.call('/sessions/' + id + '/messages', { text })
  const partial = (text: string) => env.admin.call('/sessions/' + id + '/partial', { text })
  const session = () => env.store.getSession(id)!
  const user = () => session().messages.findLast((m) => m.role === 'user')!
  const jobs = () => env.store.state.tasks.filter((j) => j.sessionId === id)
  const replay = (expected: string) =>
    planEvaluation(env.store.state, {
      id: 'order-reference',
      agentId: session().agentId,
      text: user().text,
      expected,
      origin: { kind: 'turn', sessionId: id, messageId: user().id },
    })
  return { send, partial, session, user, jobs, replay }
}

test('语音草稿不执行，终稿中的 SC 前缀与八位数字合并后覆盖旧单', async (t) => {
  const env = await environment(t)
  for (const [prior, spoken, target] of [
    [first, 'SC 20260519', second],
    [second, 'ＳＣ　２０２６０５１８', first],
    [first, 'sc   20260519', second],
  ]) {
    await t.test(spoken, async () => {
      const { send, partial, user, jobs, replay } = await voice(env)
      await send('查订单 ' + prior)
      const before = structuredClone(jobs())
      await partial('取消订单 ' + spoken.slice(0, -2))
      assert.deepEqual(jobs(), before)
      const text = '取消订单 ' + spoken
      await send(text)
      assert.equal(user().text, text)
      const writes = jobs().filter((j) => j.capabilityId === 'order.cancel')
      assert.deepEqual(
        writes.map((j) => [j.input.orderId, j.status]),
        [[target, 'waiting_approval']],
      )
      assert.deepEqual(
        replay('order.cancel').map((p) => p.intent.entities.orderId),
        [target],
      )
      await env.reopenWorkspace()
      const job = jobs().find((j) => j.id === writes[0].id)!
      assert.equal(job.input.orderId, target)
      const original = structuredClone(env.store.state.orders?.find((o) => o.id === prior))
      assert.ok(original)
      await env.admin.call('/tasks/' + job.id + '/approve', {})
      assert.equal(jobs().find((j) => j.id === job.id)?.status, target === first ? 'completed' : 'failed')
      assert.deepEqual(
        env.store.state.orders?.find((o) => o.id === prior),
        original,
      )
      if (target === first)
        assert.equal(env.store.state.orders?.find((o) => o.id === target)?.status, '已取消')
    })
  }
})

test('语音续办只复用明确指向的原审批，换单产生独立审批', async (t) => {
  const env = await environment(t)
  const { send, user, jobs } = await voice(env)
  await send('取消订单 ' + first)
  const origin = user().id
  await send('继续取消订单 SC 20260519')
  assert.equal(user().caseInfo?.continuedFrom, undefined)
  assert.deepEqual(
    jobs()
      .map((j) => j.input.orderId)
      .sort(),
    [first, second],
  )
  const before = structuredClone(jobs())
  assert.ok(before.every((j) => j.status === 'waiting_approval' && j.attempts === 0))
  await send('继续取消订单 ＳＣ　２０２６０５１８')
  assert.equal(user().caseInfo?.continuedFrom, origin)
  assert.deepEqual(jobs(), before)
})

test('续办时追问残缺单号，补回同一单仅展示原审批，补回新单只申请一次', async (t) => {
  const env = await environment(t)
  for (const [reply, target] of [
    [first, first],
    ['订单号 SC 20260518', first],
    [second, second],
  ]) {
    await t.test(reply, async () => {
      const { send, jobs, user, replay } = await voice(env)
      await send('取消订单 ' + first)
      const origin = user().id
      const original = jobs()[0].id
      await send('继续取消订单 SC')
      assert.equal(user().caseInfo?.continuedFrom, undefined)
      assert.equal(jobs().length, 1)
      await env.reopenWorkspace()
      await send(reply)
      const same = target === first
      assert.deepEqual(
        jobs()
          .map((j) => j.input.orderId)
          .sort(),
        same ? [first] : [first, second],
      )
      assert.equal(jobs().find((j) => j.id === original)?.input.orderId, first)
      assert.ok(
        jobs().every(
          (j) => j.capabilityId === 'order.cancel' && j.status === 'waiting_approval' && j.attempts === 0,
        ),
      )
      assert.equal(user().caseInfo?.continuedFrom, same ? origin : undefined)
      const plans = replay('order.cancel')
      assert.deepEqual(
        plans.map((p) => [p.intent.type, p.intent.entities.orderId, p.calls.length]),
        [['order.cancel', target, same ? 0 : 1]],
      )
    })
  }
})

test('拒绝中的 SC 断句只撤回目标单，残号、尾号分离时保留全部审批', async (t) => {
  const env = await environment(t)
  for (const [ref, target] of [
    ['SC', null],
    ['，Ｓ', null],
    ['，订 单 号 是', null],
    ['，订单号码是', null],
    ['，订单好是', null],
    ['SC2026 0518', null],
    ['SC20260518 9', null],
    ['订单号 二 零 二 六 零 五 一 八', null],
    ['订单号 二、零、二、六、零、五、幺、八', null],
    ['SC20260518。九', null],
    ['SC20260518。九 谢谢', null],
    ['，九元', null],
    ['SC 20260518', first],
    ['，订单号，SC 20260518', first],
    ['ＳＣ　２０２６０５１８', first],
  ] as const) {
    await t.test(ref, async () => {
      const { send, jobs } = await voice(env)
      await send('申请退款 ' + first)
      await send('申请退款 ' + second)
      const before = structuredClone(jobs())
      assert.deepEqual(before.map((j) => j.input.orderId).sort(), [first, second])
      assert.ok(before.every((j) => j.status === 'waiting_approval' && j.attempts === 0))
      await send('不要退款 ' + ref)
      if (!target) {
        assert.deepEqual(jobs(), before)
        return
      }
      await send('不要退款 ' + ref)
      await env.reopenWorkspace()
      assert.equal(jobs().length, 2)
      for (const prev of before) {
        const job = jobs().find((j) => j.id === prev.id)!
        assert.equal(job.input.orderId, prev.input.orderId)
        assert.equal(job.attempts, 0)
        if (prev.input.orderId === target) {
          assert.equal(job.status, 'cancelled')
          await env.admin.call('/tasks/' + job.id + '/approve', {}, 400)
        } else assert.equal(job.status, 'waiting_approval')
      }
    })
  }
})

test('含糊数字、金额和残缺单号必须澄清，不能继承旧单、续办或送审', async (t) => {
  const env = await environment(t)
  for (const text of [
    '申请退款 123456',
    '退款 99 元',
    '申请退款 订单号 二 零 二 六 零 五 一 九',
    '申请退款 订单号 二 零 二 六 零 五 一 九号',
    '申请退款，单号',
    '申请退款，订单编号',
    '申请退款，我的订单号码是',
    '申请退款，订单号是：',
    '申请退款，订单号码试。',
    '取消订单，订单好试。',
    '申请退款 订单编号是二〇二六零五幺九',
    '申请退款 订单编号是2026-0519。',
    '申请退款 订单号 ２０２６。零 五 一 九',
    '取消订单 SC',
    '取消订单 S',
    '取消订单 SC2026',
    '取消订单 SC2026 0519',
    '取消订单 SC20260518 9',
    ...['、9', '；9', '：9', '！9', '。九'].map((ending) => '取消订单 ' + first + ending),
    '继续取消订单 SC',
    '继续取消订单 SC20260518 9',
    '继续取消订单 订单号 二 零 二 六 零 五 一 九',
  ]) {
    await t.test(text, async () => {
      const { send, session, user, jobs, replay } = await voice(env)
      await send((text.startsWith('继续') ? '取消订单 ' : '查订单 ') + first)
      const before = structuredClone(jobs())
      await send(text)
      assert.deepEqual(jobs(), before)
      assert.equal(user().caseInfo?.continuedFrom, undefined)
      assert.match(session().messages.at(-1)!.text, /单号|订单编号|完整.*订单/)
      const plans = replay(text.includes('退款') ? 'order.refund' : 'order.cancel')
      assert.ok(plans.length)
      for (const plan of plans) {
        assert.equal(plan.intent.entities.orderId, undefined)
        assert.deepEqual(plan.calls, [])
      }
    })
  }
})

test('数字识别区分独立单号、口述金额和有单位的数量或日期', () => {
  for (const value of ['九元', '一百块', '九毛', '九分', '99.90 元', '九 点 九 元', '９９％']) {
    for (const text of ['申请退款 ' + value, '不要退款，' + value]) {
      assert.equal(hasUnclearOrderDigits(text), true, text)
      assert.equal(orderReference(text).ambiguous, true, text)
    }
  }
  for (const suffix of [
    '，九件商品',
    '。９个包裹',
    '，五月十九日下单的',
    '，2026-05-19 发货',
    '；9:30 送到',
    '，星期一',
    '，晚上九点四十',
    '。运费九元',
    '；运费 9.99 元',
    '，一起查物流',
  ]) {
    const text = '查订单 ' + first + suffix
    assert.equal(hasUnclearOrderDigits(text), false, text)
    assert.deepEqual(orderReference(text).ids, [first], text)
  }
  assert.equal(hasUnclearOrderDigits('不要退款 123456'), false)
  assert.equal(hasUnclearOrderDigits('申请退款 订单号 123456'), false)
  assert.equal(hasUnclearOrderDigits('取消订单'), false)
  for (const text of ['申请退款，订单号 2026-05-19', '取消订单 2026年5月19日', '申请退款 订单号 123456件'])
    assert.equal(orderReference(text).ambiguous, true, text)
  for (const id of ['SC123', 'SC456', 'SC404404']) {
    assert.deepEqual(orderReference("Cancel Frank's order " + id).ids, [id])
    assert.deepEqual(orderReference('取消订单，订单号，' + id).ids, [id])
  }
})

test('用户明示即将提供单号，空标签不借上一笔，完整补号才发起撤单', async (t) => {
  const env = await environment(t)
  for (const [prompt, reply, target] of [
    ['取消订单，订单号是', 'SC 20260519', second],
    ['请帮我取消订单,我的订单编号是。', '123456', '123456'],
  ]) {
    const { send, jobs, replay } = await voice(env)
    await send('查订单 ' + first)
    const before = structuredClone(jobs())
    await send(prompt)
    assert.deepEqual(jobs(), before)
    await env.reopenWorkspace()
    await send(reply)
    assert.deepEqual(
      jobs().map((j) => [j.capabilityId, j.input.orderId, j.status]),
      [
        ['order.cancel', target, 'waiting_approval'],
        ['order.query', first, 'completed'],
      ],
    )
    assert.deepEqual(
      replay('order.cancel').map((p) => [p.intent.type, p.intent.entities.orderId]),
      [['order.cancel', target]],
    )
  }
})

test('口述单号澄清跨重启保留待办，补全后只送审正确的单号', async (t) => {
  const env = await environment(t)
  const { send, user, jobs, replay } = await voice(env)
  await send('查订单 ' + first)
  const before = structuredClone(jobs())
  const text = '申请退款 订单号 二 零 二 六 零 五 一 九'
  await send(text)
  assert.equal(user().text, text)
  assert.deepEqual(jobs(), before)
  await env.reopenWorkspace()
  assert.deepEqual(
    replay('order.refund').flatMap((p) => p.calls),
    [],
  )
  await send('ＳＣ　２０２６０５１９')
  assert.deepEqual(
    jobs().map((j) => [j.capabilityId, j.input.orderId, j.status]),
    [
      ['order.refund', second, 'waiting_approval'],
      ['order.query', first, 'completed'],
    ],
  )
  assert.deepEqual(
    replay('order.refund').map((p) => [p.intent.type, p.intent.entities.orderId]),
    [['order.refund', second]],
  )
})

test('明确标注单号和被追问后单独回答数字仍可按原值发起审批', async (t) => {
  const env = await environment(t)
  for (const turns of [['申请退款 订单号 123456'], ['申请退款', '123456']]) {
    const { send, jobs } = await voice(env)
    for (const text of turns) await send(text)
    assert.deepEqual(
      jobs().map((j) => [j.capabilityId, j.input.orderId, j.status]),
      [['order.refund', '123456', 'waiting_approval']],
    )
  }
})

test('历史错单和明确改查产生的旧写审批，重启后仍在派发前拒绝执行', async (t) => {
  const env = await environment(t)
  for (const text of [
    '取消订单 SC 20260519',
    '取消订单 SC20260518 9',
    '取消订单 SC20260518。九',
    '取消订单 订单号 二 零 二 六 零 五 一 九',
    '改查 SC20260518',
  ]) {
    const { send, user, jobs } = await voice(env)
    await send('取消订单 SC20260518')
    const before = structuredClone(env.store.state.orders)
    const [job] = jobs()
    assert.equal(job.status, 'waiting_approval')
    // Persist the inconsistent evidence produced by the older planner.
    job.input.text = text
    user().text = text
    await env.reopenWorkspace()
    await env.admin.call('/tasks/' + job.id + '/approve', {})
    const [blocked] = jobs()
    assert.equal(blocked.status, 'failed', text)
    assert.equal(blocked.attempts, 0)
    assert.match(blocked.error!, /重新发起/)
    assert.deepEqual(env.store.state.orders, before)
    assert.ok(!env.store.state.events.some((e) => e.taskId === job.id && e.type === 'execution.dispatched'))
  }
})

test('撤回后再报完整单号不重建已撤回审批，也不补给上次续办的残缺请求', async (t) => {
  const env = await environment(t)
  const { send, jobs, replay } = await voice(env)
  await send('申请退款 SC20260518')
  await send('继续申请退款 SC')
  await send('不要退款 SC 20260518')
  await env.reopenWorkspace()
  await send('SC20260518')
  assert.deepEqual(
    jobs().map((j) => [j.capabilityId, j.status]),
    [
      ['order.query', 'completed'],
      ['order.refund', 'cancelled'],
    ],
  )
  assert.deepEqual(
    replay('order.query').map((p) => p.intent.type),
    ['order.query'],
  )
})

test('订单上下文不能把金额、编号片段和另一分句的单号拼成退款目标', async (t) => {
  const env = await environment(t)
  for (const text of [
    '退款 一百元',
    '退款 123456 省钱',
    '申请退款 123456，查订单 SC20260519',
    '申请退款 123456，查订单 SC 20260519',
  ]) {
    const { send, jobs, replay } = await voice(env)
    await send('查订单 SC20260518')
    await send(text)
    assert.ok(!jobs().some((j) => j.capabilityId === 'order.refund'), text)
    assert.ok(!replay('order.refund').some((p) => p.calls.some((c) => c.id === 'order.refund')), text)
  }
})
