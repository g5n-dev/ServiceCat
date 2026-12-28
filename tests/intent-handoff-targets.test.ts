import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Session, Task } from '../shared.ts'
import { humanWithdrawalIndex } from '../server/humanWithdrawal.ts'
import { fixture, orderId as a, other as b, capabilityId } from './connectorFixture.ts'

const refundA = '甲退款',
  refundB = '乙退款',
  cancelA = '甲取消订单',
  cancelB = '乙取消订单'
function label(j: Task) {
  assert.ok(j.input.orderId === a || j.input.orderId === b)
  if (j.capabilityId === capabilityId) return j.input.orderId === a ? refundA : refundB
  if (j.capabilityId === 'order.cancel') return j.input.orderId === a ? cancelA : cancelB
  return j.capabilityId
}

async function setup(t: TestContext) {
  const f = await fixture(t)
  return async (text: string, expected: string[], restore = false) => {
    const v = await f.open()
    await v.send()
    await v.send('申请退款 ' + b)
    await v.send('取消订单 ' + a)
    await f.admin.call('/sessions/' + v.id + '/takeover', {})
    const read = async () =>
      ((await f.admin.call('/state')).tasks as Task[]).filter((j) => j.sessionId === v.id)
    const old = await read()
    assert.deepEqual(old.map(label).sort(), [refundA, refundB, cancelA].sort())
    await v.send(text)
    const source = v.session().messages.at(-1)!
    assert.ok(source.caseInfo?.humanOnly)
    if (restore) {
      await f.env.reopenWorkspace()
      await f.admin.call('/sessions/' + v.id + '/resume', {})
    }
    const rows = await read()
    const alerts = rows.filter((j) => j.withdrawalChoice?.human)
    assert.deepEqual(alerts.map(label).sort(), [...expected].sort(), text)
    for (const j of alerts) {
      assert.equal(j.withdrawalChoice?.messageId, source.id)
      const stale = old.find((k) => j.id === k.id)!
      await f.admin.call(
        '/tasks/' + j.id + '/approve',
        { withdrawalChoiceId: stale.withdrawalChoiceVersion ?? null },
        409,
      )
    }
    assert.ok(v.jobs().every((j) => j.status === 'waiting_approval' && !j.attempts))
    assert.equal(f.traffic.length, 0)
  }
}

test('人工同单明确并列的撤回对象分别提示，重启和交还后每个旧审批窗口都失效', async (t) => {
  const check = await setup(t)
  for (const text of [
    a + ' 的退款和取消订单申请都撤回。',
    '请撤回 ' + a + ' 的退款和取消订单申请。',
    '撤销 ' + a + ' 的退款申请及取消订单申请。',
    a + ' 的退款和取消订单两笔申请都不要办了。',
    '订单 ' + a + '，退款和取消订单申请都撤回。',
    'Please withdraw my refund and cancellation requests for ' + a + '.',
  ])
    await check(text, [refundA, cancelA], true)
})

test('人工撤回按两笔退款和各自的保留指令确定对象，不影响同单撤单申请', async (t) => {
  const check = await setup(t)
  for (const text of [
    b + ' 的退款申请保留并请撤回 ' + a + ' 的退款申请。',
    '请取消我为订单 ' + a + ' 提交的退款申请。',
    '只撤 ' + a + ' 的退款申请，' + b + ' 订单的退款先别撤。',
    'Please withdraw my refund for ' + a + '. Keep my refund for ' + b + '.',
    'Do not withdraw the refund for ' + b + ' but withdraw my refund for ' + a + '.',
    '请撤回 ' + a + ' 的退款申请，' + b + ' 的退款进度怎么样？',
    a + ' 的退款撤回就可以了，' + b + ' 正常。',
    a + ' 不退了，' + b + ' 继续退款。',
    a + ' 这笔退款申请作废。',
    a + ' 的退款申请和 ' + b + ' 的取消订单申请，只撤回 ' + a + ' 的退款申请。',
    '请撤回 ' + a + ' 的退款申请，另外手续费怎么算？',
  ])
    await check(text, [refundA])
  await check(a + '、' + b + ' 的退款申请都不要了，请撤回。', [refundA, refundB])
})

test('人工关于撤回条件、疑问、否认和非业务对象不产生新警告', async (t) => {
  const check = await setup(t)
  for (const text of [
    '如果撤回 ' + a + ' 的退款申请，要手续费吗？',
    a + ' 撤回退款申请后，手续费怎么办？',
    '请别撤回 ' + a + ' 的退款申请和取消订单申请。',
    '请问能只撤 ' + a + ' 的退款申请吗？',
    '取消订单 ' + a,
    '请撤回我问 ' + a + ' 退款的消息。',
    '如果免费，请撤回 ' + a + ' 的退款申请。',
    '如果 ' + b + ' 已发货，请撤回 ' + a + ' 的退款申请。',
    a + ' 未发货才撤回退款申请。',
    '撤回 ' + a + ' 退款申请，会扣钱么？',
    '请不要撤回 ' + a + ' 的退款申请及取消订单申请。',
    'Do not withdraw my refund for ' + a + '.',
    'Please don’t retract my refund for ' + a + '.',
    'If it is free, withdraw my refund for ' + a + '.',
    'If order ' + b + ' is complete, please withdraw the refund for ' + a + '.',
  ])
    await check(text, [])
  await check(a + ' 退款申请保留，取消订单申请撤回。', [cancelA])
})

test('人工长记录同单多业务按日志先后选择，补号范围与相同话术在每次检索分别核对', () => {
  const s: Session = {
    id: 'long',
    name: '示例',
    channel: 'chat',
    agentId: 'mia',
    status: 'human',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    intents: [],
  }
  function entry(text: string, manual = false) {
    const id = 'm' + s.messages.length
    s.messages.push({ id, text, createdAt: 1, role: 'user', caseInfo: manual ? { humanOnly: true } : {} })
    return id
  }
  function submit(orderId: string, id: string, type = 'order.refund') {
    const messageId = entry((type === 'order.refund' ? '申请退款 ' : '取消订单 ') + orderId)
    s.intents.push({
      id,
      messageId,
      type,
      status: 'waiting_approval',
      risk: 'high',
      confidence: 1,
      revision: 1,
      createdAt: 1,
      entities: { orderId },
    })
  }
  for (let i = 0; i < 32; i++) submit('SC' + (20261000 + i), 'other' + i)
  submit(a, 'initial')
  submit(a, 'cancel', 'order.cancel')
  const words = '撤回 ' + a + ' 的退款申请'
  const start = s.messages.length
  entry(words, true)
  entry(a, true)
  submit(a, 'later')
  entry(words, true)
  const resolve = humanWithdrawalIndex(s)
  const select = (at: number, prior?: string[]) => [...resolve(s.messages[at], at, prior)]
  assert.deepEqual(select(start), ['initial'])
  assert.deepEqual(select(start + 1, ['initial', 'later']), ['initial'])
  assert.deepEqual(select(start + 1, ['cancel']), ['cancel'])
  assert.deepEqual(select(start + 3), ['initial', 'later'])
  assert.deepEqual(select(start), ['initial'])
  s.intents.find((i) => i.id === 'initial')!.orderAttemptAbsent = true
  assert.deepEqual([...humanWithdrawalIndex(s)(s.messages[start + 3], start + 3)], ['later'])
})

test('人工撤回的相同表达逐次绑定新单号，改词、补号、别名和另一会话均独立核对', async (t) => {
  const f = await fixture(t)
  const first = await f.open()
  await first.send()
  await first.send('申请退款 ' + b)
  await first.send('取消订单 ' + b)
  const second = await f.open()
  await second.send('办理返款 ' + b)
  const ask = (id: string) => '请撤回 ' + id + ' 的退款申请。'
  const ids = (v: typeof first, words: string[]) => {
    const session = structuredClone(v.session())
    const start = session.messages.length
    for (const text of words)
      session.messages.push({
        id: 'h' + session.messages.length,
        text,
        role: 'user',
        caseInfo: { humanOnly: true },
        createdAt: 1,
      })
    const match = humanWithdrawalIndex(session)
    return session.messages.slice(start).map((m, i) => {
      const owners = match(m, start + i)
      // Re-parse this message without any earlier phrase entries.
      assert.deepEqual([...owners], [...humanWithdrawalIndex(session)(m, start + i)], m.text)
      return v
        .jobs()
        .filter((j) => owners.has(j.intentId))
        .map(label)
        .sort()
    })
  }
  const words = [
    ask(a),
    ask(b),
    ask('SC00000000'),
    ask('SC99999999'),
    ask('ＳＣ２０２６０５１９'),
    ask('SC 20260518'),
    ask('SC2026'),
    ask(b + '、9'),
    ask(b + '元'),
    ask('SC2026 0519'),
    ask(b).replace('。', '？'),
    '不要' + ask(b),
    '如果免费，' + ask(b),
    '请撤回 ' + b + ' 的取消订单申请。',
    ask(b),
    '请撤回 ' + b + ' 的退款和取消订单申请。',
    '请撤回 ' + a + ' 的退款申请，保留 ' + b + '。',
    ...Array.from({ length: 24 }, (_, i) => ask('SC' + (20261201 + i))),
    ask(b),
    ask(a),
  ]
  const answers = ids(first, words)
  assert.deepEqual(answers.slice(0, 6), [[refundA], [refundB], [], [], [refundB], [refundA]])
  assert.ok(answers.slice(6, 13).every((x) => !x.length))
  assert.deepEqual(answers.slice(13, 17), [[cancelB], [refundB], [cancelB, refundB].sort(), [refundA]])
  assert.ok(answers.slice(17, -2).every((x) => !x.length))
  assert.deepEqual(answers.slice(-2), [[refundB], [refundA]])
  assert.deepEqual(ids(second, [ask(a), ask(b), '请撤回办理返款']), [[], [refundB], [refundB]])
  assert.equal(f.traffic.length, 0)
})
