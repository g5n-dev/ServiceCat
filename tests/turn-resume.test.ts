import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Intent, Message, Session } from '../shared.ts'
import { createRuntime } from '../server/runtime.ts'
import { seed } from '../server/seed.ts'

function setup(t: TestContext) {
  const state = seed(false)
  const session: Session = {
    id: 's',
    name: '测试',
    agentId: 'mia',
    channel: 'voice',
    status: 'active',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    intents: [],
    messages: [],
  }
  state.sessions.push(session)
  const runtime = createRuntime({
    state,
    emit() {},
    save() {},
    decrypt: (value) => value,
    generate: async () => assert.fail('业务续接不应调用模型'),
  })
  t.after(() => runtime.close())

  async function ask(text: string, interrupt = false) {
    const pending = runtime.send(session.id, text)
    if (interrupt) runtime.interrupt(session.id)
    await pending
    const input = session.messages.findLast((m) => m.role === 'user')!
    assert.equal(input.text, text)
    if (interrupt) {
      assert.equal(input.caseInfo?.interrupted, true)
      // A stopped reply releases send() before its background reads finish.
      const until = Date.now() + 1500
      while (state.tasks.some((job) => ['created', 'running', 'queued', 'verifying'].includes(job.status))) {
        assert.ok(Date.now() < until, '后台业务未完成')
        await delay(5)
      }
    }
    return {
      input,
      intents: session.intents.filter((i) => i.messageId === input.id),
      answer: session.messages.find((m) => m.turnId === input.id && m.role === 'assistant')?.text ?? '',
    }
  }
  const cancellations = () => state.tasks.filter((job) => job.capabilityId === 'order.cancel')
  return { state, ask, cancellations }
}

function linked(input: Message, source: Intent) {
  assert.ok(source.messageId)
  assert.equal(input.caseInfo?.continuedFrom, source.messageId)
  assert.deepEqual(input.caseInfo?.continuedIntentIds, [source.id])
}

test('待补订单号时插问另一单物流，继续撤单仍需补参，客户补单后只提一次审批', async (t) => {
  const { ask, cancellations } = setup(t)
  const {
    intents: [missing],
  } = await ask('取消订单')
  assert.equal(missing.status, 'missing')
  await ask('查物流 SC20260519')
  const next = await ask('继续取消订单')
  assert.equal(cancellations().length, 0)
  assert.equal(missing.status, 'missing')
  assert.match(next.answer, /订单号/)
  linked(next.input, missing)
  const filled = await ask('SC20260518')
  assert.equal(filled.intents[0].resumesId, missing.id)
  assert.equal(cancellations().length, 1)
  assert.equal(cancellations()[0].input.orderId, 'SC20260518')
  assert.equal(cancellations()[0].status, 'waiting_approval')
})

for (const request of ['继续取消订单', '继续取消订单 SC20260518']) {
  test('打断撤单后插问另一单物流，' + request + ' 只能引用原审批', async (t) => {
    const { ask, state, cancellations } = setup(t)
    const {
      intents: [original],
    } = await ask('取消订单 SC20260518', true)
    const [job] = cancellations()
    const query = await ask('查物流 SC20260519')
    assert.match(query.answer, /SC20260519/)
    const next = await ask(request)
    assert.equal(state.tasks.length, 2)
    assert.equal(cancellations()[0].id, job.id)
    assert.equal(job.intentId, original.id)
    assert.equal(job.status, 'waiting_approval')
    assert.equal(job.attempts, 0)
    assert.match(next.answer, /审批/)
    linked(next.input, original)
  })
}

test('纠正已回答的插问不会撤回之前被打断的审批', async (t) => {
  const { ask, cancellations } = setup(t)
  const {
    intents: [original],
  } = await ask('取消订单 SC20260518', true)
  await ask('查物流 SC20260519')
  const corrected = await ask('不对，我的意思是查物流 SC20260518')
  assert.match(corrected.answer, /SC20260518/)
  assert.equal(cancellations().length, 1)
  assert.equal(cancellations()[0].status, 'waiting_approval')
  assert.equal(original.contextClosed, undefined)
  linked((await ask('继续取消订单')).input, original)
  assert.equal(cancellations().length, 1)
})

test('同一轮查两单，选定第一单后继续与后续办理都保留已选订单', async (t) => {
  const { state, ask, cancellations } = setup(t)
  const { intents } = await ask('查订单 SC20260518，查订单 SC20260519', true)
  assert.equal(intents.length, 2)
  const selected = intents.find((i) => i.entities.orderId === 'SC20260518')!
  for (const request of ['继续查订单 SC20260518', '继续', '继续查订单']) {
    const next = await ask(request)
    assert.match(next.answer, /SC20260518/)
    assert.doesNotMatch(next.answer, /SC20260519/)
    linked(next.input, selected)
  }
  assert.deepEqual(
    state.tasks.map((j) => j.attempts),
    [1, 1],
  )
  await ask('取消订单')
  assert.equal(cancellations().length, 1)
  assert.equal(cancellations()[0].input.orderId, 'SC20260518')
  assert.equal(cancellations()[0].status, 'waiting_approval')
})

test('续接并纠正查单意图时，同一轮的撤单审批保持不变', async (t) => {
  const { ask, cancellations } = setup(t)
  const { intents } = await ask('查订单 SC20260518，没发货就取消', true)
  const query = intents.find((i) => i.type === 'order.query')!
  const write = intents.find((i) => i.type === 'order.cancel')!
  const next = await ask('继续查订单')
  assert.match(next.answer, /SC20260518/)
  assert.doesNotMatch(next.answer, /审批/)
  const correction = await ask('不对，我要查物流 SC20260518')
  assert.match(correction.answer, /SC20260518/)
  assert.equal(cancellations().length, 1)
  assert.equal(cancellations()[0].intentId, write.id)
  assert.equal(cancellations()[0].status, 'waiting_approval')
  assert.equal(write.contextClosed, undefined)
  linked(next.input, query)
})

test('多笔被打断的撤单均待审批，省略单号先澄清，客户指定原单号后仅复用该笔', async (t) => {
  const { ask, cancellations } = setup(t)
  const {
    intents: [first],
  } = await ask('取消订单 SC20260518', true)
  await ask('取消订单 SC20260519', true)
  const next = await ask('继续取消订单')
  assert.match(next.answer, /订单号|哪一|选择|请指定/)
  assert.equal(next.input.caseInfo?.continuedFrom, undefined)
  assert.equal(cancellations().length, 2)
  const selected = await ask('继续取消订单 SC20260518')
  linked(selected.input, first)
  assert.equal(cancellations().length, 2)
  assert.ok(cancellations().every((job) => job.status === 'waiting_approval' && !job.attempts))
})

test('客户明确指定新的撤单订单号，正常发起独立审批', async (t) => {
  const { ask, cancellations } = setup(t)
  await ask('取消订单 SC20260518', true)
  await ask('查物流 SC20260519')
  const next = await ask('继续取消订单 SC20260519')
  assert.equal(next.input.caseInfo?.continuedFrom, undefined)
  assert.equal(next.input.caseInfo?.continuedIntentIds, undefined)
  assert.deepEqual(
    cancellations()
      .map((job) => job.input.orderId)
      .sort(),
    ['SC20260518', 'SC20260519'],
  )
  assert.ok(cancellations().every((job) => job.status === 'waiting_approval' && !job.attempts))
})

test('礼貌前缀、英文和复合输入都不能重送撤单，明确另一单要重新补号', async (t) => {
  const { ask, cancellations } = setup(t)
  const {
    intents: [initial],
  } = await ask('取消订单 SC20260518', true)
  for (const sentence of ['请帮我继续取消订单', '麻烦继续取消订单', 'continue cancel order SC20260518']) {
    await ask('查物流 SC20260519')
    const next = await ask(sentence)
    assert.equal(cancellations().length, 1, sentence)
    linked(next.input, initial)
  }
  for (const sentence of [
    '继续取消订单 SC20260518，同时查物流 SC20260518',
    '继续取消订单 SC20260518，另外耳机保修多久',
  ]) {
    const next = await ask(sentence)
    assert.equal(cancellations().length, 1, sentence)
    assert.match(next.answer, /分开/)
  }
  const other = await ask('继续取消另一笔订单')
  assert.match(other.answer, /订单号/)
  assert.equal(other.input.caseInfo?.continuedFrom, undefined)
  assert.equal(cancellations().length, 1)
})
