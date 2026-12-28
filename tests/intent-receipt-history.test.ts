import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { receiptOrdinal } from '../server/receiptSelection.ts'
import { unavailableInquiry } from '../server/receiptInquiry.ts'
import { fixture, orderId as a, other as b, capabilityId, note } from './connectorFixture.ts'

const refund = '退款 ' + a
const withdraw = '撤回退款 ' + a
const first = '第一笔退款 ' + a + ' 处理了吗？'
const second = '第二笔退款 ' + a + ' 处理了吗？'
const third = '第三笔退款 ' + a + ' 处理了吗？'

async function history(t: TestContext) {
  const ctx = await fixture(t)
  const user = await ctx.open()
  const { send, session, jobs } = user
  const reply = () => session().messages.at(-1)!
  const current = () => session().intents.at(-1)!
  const reads = () =>
    jobs().filter((job) => job.capabilityId === 'order.query' && job.input.intent === 'order.query')
  const ask = async (text: string, owner?: string) => {
    await send(text)
    assert.equal(current().inquiryFor, 'order.refund', text)
    assert.equal(current().inquiryIntentId, owner, text)
    assert.equal(reply().card, undefined)
    return reply().text
  }
  return { ...ctx, ...user, reply, ask, last: current, reads }
}

test('申请序号与订单号分开，拒绝无效、冲突、溢出的序号', () => {
  for (const text of ['第一次', '第一笔', '最初那笔', '首次', 'my first refund', '第１笔'])
    assert.equal(receiptOrdinal(text), 1, text)
  for (const text of ['the second refund for ' + a, '第二笔', '第2次办理'])
    assert.equal(receiptOrdinal(text), 2, text)
  for (const text of ['第〇笔', '第0次', '第一笔和第二笔', '第99999999999999999999笔'])
    assert.equal(receiptOrdinal(text), 'ambiguous', text)
  assert.equal(receiptOrdinal('最后一笔退款'), 'last')
  assert.equal(receiptOrdinal('上一次退款 ' + a), undefined)
})

test('同单两次退款按申请顺序；未提交的补号、重述和插问不占序号，超界不查最新', async (t) => {
  const { send, current, ask, last, env, jobs, traffic, admin, id } = await history(t)
  await send('申请退款')
  await send(a)
  const old = current()
  await send(withdraw)
  await send(refund)
  const recent = current()
  await send(refund)
  assert.equal(jobs().length, 2)
  assert.equal(old.status, 'cancelled')
  assert.match(await ask(first, old.intentId), /撤销/)
  const messageId = last().messageId
  await env.reopenWorkspace()
  for (const text of [
    '再说一遍',
    'repeat that',
    '第一次退款 ' + a + ' 的进度',
    'What is the status of my first refund for ' + a + '?',
  ])
    assert.match(await ask(text, old.intentId), /撤销/, text)
  for (const text of [second, '最后一笔退款 ' + a + ' 的进度', refund + ' 处理了吗？'])
    assert.match(await ask(text, recent.intentId), /审批/, text)
  for (const text of [third, '再说一遍']) {
    assert.match(await ask(text), /没有找到.*第3笔/)
    assert.equal(last().inquiryOrdinal, 3)
    assert.equal(last().inquiryResult, 'not_found')
  }
  await send('第一笔退款处理了吗？')
  assert.equal(last().inquiryResult, 'missing_order')
  await send('营业时间')
  assert.match(await ask(a, old.intentId), /撤销/)
  const before = structuredClone(jobs())
  const { original, branch } = await admin.call('/evaluations/branch', {
    sessionId: id,
    messageId,
    inputs: [first, second, third],
    sandbox: { tools: {} },
  })
  assert.deepEqual(original, branch[0])
  assert.match(original.reply, /撤销/)
  assert.match(branch[1].reply, /审批/)
  assert.match(branch[2].reply, /没有找到/)
  assert.deepEqual(jobs(), before)
  await admin.call('/tasks/' + old.id + '/approve', {}, 400)
  assert.equal(traffic.length, 0)
})

test('同轮按分句区分同单与跨单的第几笔，重查只读原申请', async (t) => {
  const { send, current, session, ask, reply, traffic } = await history(t)
  await send(refund)
  const old = current()
  await send(withdraw)
  await send(refund)
  const recent = current()
  await send('退款 ' + b)
  await send('第一笔退款 ' + a + ' 的进度，第二笔退款 ' + b + ' 的进度')
  assert.match(reply().text, /SC20260518.*撤销/)
  assert.match(reply().text, /没有找到订单 SC20260519/)
  assert.deepEqual(
    session()
      .intents.slice(-2)
      .map((i) => i.inquiryIntentId),
    [old.intentId, undefined],
  )
  await send('第一笔退款 ' + a + ' 处理了吗，第二笔退款 ' + a + ' 处理了吗？')
  assert.match(reply().text, /第1笔申请.*撤销.*\n第2笔申请.*审批/)
  assert.deepEqual(
    session()
      .intents.slice(-2)
      .map((i) => i.inquiryOrdinal),
    [1, 2],
  )
  assert.deepEqual(
    session()
      .intents.slice(-2)
      .map((i) => i.inquiryIntentId),
    [old.intentId, recent.intentId],
  )
  await send(first + '另外查物流 ' + b)
  await send('再说一遍')
  assert.match(reply().text, /多项结果/)
  assert.match(await ask(a, old.intentId), /撤销/)
  for (const [input, owner] of [
    [second, recent.intentId],
    [third, undefined],
  ] as const) {
    await send(first + '另外查物流 ' + b)
    await send('再说一遍')
    await send('营业时间')
    await ask(input, owner)
  }
  assert.equal(traffic.length, 0)
})

test('审批读取按提问前的申请定位，重启后再撤二办三不改目标，不选未来申请', async (t) => {
  const { send, ask, current, session, reads, env, admin, reply, traffic } = await history(t)
  await send(refund)
  const old = current()
  await send(withdraw)
  await send(refund)
  const recent = current()
  await admin.call('/policy', { ...env.store.state.policy, approval: 'all' })
  for (const text of [first, second, third]) assert.match(await ask(text), /审批/)
  const dialogs = reads().slice().reverse()
  assert.equal(dialogs.length, 3)
  await send(withdraw)
  await send(refund)
  const next = current()
  assert.notEqual(next.id, recent.id)
  await env.reopenWorkspace()
  for (const [n, job] of dialogs.entries()) {
    await admin.call('/tasks/' + job.id + '/approve', {})
    const intent = session().intents.find((i) => i.id === job.intentId)!
    assert.equal(intent.inquiryIntentId, [old.intentId, recent.intentId, undefined][n])
    assert.equal(intent.inquiryResult, n === 2 ? 'not_found' : 'linked')
    assert.match(reply().text, n === 2 ? /没有找到/ : /撤销/)
    assert.equal(reply().card, undefined)
  }
  assert.equal(current().status, 'waiting_approval')
  assert.equal(traffic.length, 0)
})

test('人工核实和再次申请分开归属，原能力停用后重读不展示历史结果', async (t) => {
  const { send, approve, review, path, admin, env, current, ask, traffic } = await history(t)
  await send(refund)
  const old = await approve()
  assert.equal(old.status, 'uncertain')
  await admin.call(path() + '/reconcile', { ...review(), outcome: 'not_executed' })
  await send('重新申请' + refund)
  const recent = current()
  assert.match(await ask(second, recent.intentId), /审批/)
  const result = await ask(first, old.intentId)
  assert.match(result, /人工核实.*未执行/)
  assert.ok(!result.includes(note))
  const agent = env.store.state.agents[0]
  await admin.call('/agents', {
    ...agent,
    capabilityIds: agent.capabilityIds.filter((id) => id !== capabilityId),
  })
  assert.equal(await ask('再说一遍'), unavailableInquiry)
  assert.equal(traffic.length, 1)
})

test('同单同能力的别名有独立历史时，按明确别名查自己的记录', async (t) => {
  const { send, current, ask, traffic, admin, env } = await history(t)
  const alias = '办理返款 ' + a
  await send(alias)
  const old = current()
  await send('不要' + alias)
  await send(refund)
  assert.match(await ask(alias + ' 处理了吗？', old.intentId), /撤销/)
  const rule = env.store.state.rules.find((r) => r.id === 'alias-credit')!
  await admin.call('/rules', { ...rule, enabled: false })
  assert.equal(await ask('再说一遍'), unavailableInquiry)
  assert.match(await ask(refund + ' 处理了吗？', current().intentId), /审批/)
  assert.equal(traffic.length, 0)
})

test('读取审批期间改名、问题变更或来源损坏，均不将原申请改指向另一笔', async (t) => {
  for (const change of ['alias', 'clause', 'source', 'repeat']) {
    const { send, ask, last, current, reads, admin, env, traffic, reply, session } = await history(t)
    const alias = '办理返款 ' + a
    await send(alias)
    const old = current()
    await send('不要' + alias)
    await send(refund)
    const recent = current()
    if (change === 'repeat') {
      await ask(first, old.intentId)
      last().inquiryIntentId = recent.intentId
      env.store.save(true)
      await env.reopenWorkspace()
      assert.equal(await ask('再说一遍'), unavailableInquiry)
    } else {
      await admin.call('/policy', { ...env.store.state.policy, approval: 'all' })
      await ask(change === 'alias' ? alias + ' 处理了吗？' : first)
      const read = reads()[0]
      if (change === 'alias') {
        const rule = env.store.state.rules.find((r) => r.id === 'alias-credit')!
        await admin.call('/rules', { ...rule, keywords: ['售后返款'] })
      } else if (change === 'source') {
        session().intents.find((i) => i.id === old.intentId)!.entities.orderId = b
      } else {
        read.input.text = second
      }
      env.store.save(true)
      await env.reopenWorkspace()
      await admin.call('/tasks/' + read.id + '/approve', {})
      assert.equal(last().inquiryIntentId, undefined)
      assert.equal(reply().text, unavailableInquiry, change)
    }
    assert.equal(current().status, 'waiting_approval')
    assert.equal(traffic.length, 0)
  }
})
