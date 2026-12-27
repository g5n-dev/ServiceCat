import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Intent, Message, Session, Task } from '../shared.ts'
import { refundRefusal, withdrawnAfter, staffFeeTasks } from '../server/feeAuthorization.ts'
import { seed } from '../server/seed.ts'

const a = 'SC20260518'
const b = 'SC20260519'
function fixture(alias = false) {
  const state = structuredClone(seed(false))
  const rule = state.rules.find((r) => r.type === 'order.refund')!
  const credit = { ...rule, id: 'credit', type: 'credit.return', keywords: ['办理返款'] }
  state.rules.push(credit)
  const current = alias ? credit : rule
  const owner: Intent = {
    id: 'owner',
    messageId: 'first',
    type: current.type,
    ruleId: current.id,
    status: 'waiting_approval',
    entities: { orderId: a },
    risk: 'high',
    revision: 1,
    createdAt: 1,
    confidence: 1,
  }
  const session: Session = {
    id: 's',
    agentId: 'mia',
    name: '',
    createdAt: 0,
    updatedAt: 0,
    status: 'active',
    channel: 'voice',
    intents: [owner],
    messages: [{ id: 'first', role: 'user', text: (alias ? '办理返款 ' : '退款 ') + a, createdAt: 1 }],
  }
  const task: Task = {
    id: 't',
    intentId: owner.id,
    sessionId: session.id,
    capabilityId: 'order.refund',
    orderOperation: 'order.refund',
    status: 'waiting_approval',
    attempts: 0,
    createdAt: 1,
    updatedAt: 1,
    input: { orderId: a },
  }
  state.sessions = [session]
  state.tasks = [task]
  function append(text: string, extra: Partial<Message> = {}) {
    const n = session.messages.length + 1
    const m: Message = { id: 'row-' + n, role: 'user', text, createdAt: n, ...extra }
    session.messages.push(m)
    return m
  }
  function check(target?: Message) {
    const source = target && { messageId: target.id, at: target.createdAt }
    assert.deepEqual(refundRefusal(state, session, owner), source)
    assert.equal(
      withdrawnAfter(state, session, owner, 0, 'order.refund', false),
      target ? 'application' : undefined,
    )
    const [row] = staffFeeTasks(state, [task])
    assert.deepEqual(row.refundWithdrawalSource, source)
    assert.equal(row.refundApplicationWithdrawn, target ? true : undefined)
    assert.equal(task.refundApplicationWithdrawn, undefined)
  }
  return { state, owner, session, task, credit, append, check }
}

test('连续 80 条其他单撤回不必查找本单别名，首个本单请求仍逐次核对原话和规则', () => {
  const { state, owner, session, credit, append, check } = fixture(true)
  for (let n = 0; n < 80; n++) {
    append('撤回办理返款 SC' + (20260600 + n))
    append('请核对订单。', { role: 'assistant' })
  }
  let reads = 0
  const rules = {
    get rules() {
      reads++
      return state.rules
    },
  }
  assert.equal(refundRefusal(rules, session, owner), undefined)
  assert.equal(reads, 0)
  const first = append('请撤回 ' + a + ' 的办理返款申请')
  const second = append('撤回办理返款 ' + a)
  check(first)
  first.text = '撤回办理返款 ' + b
  check(second)
  credit.keywords[0] = '退回款项'
  check()
  credit.keywords[0] = '办理返款'
  check(second)
  assert.deepEqual(refundRefusal(rules, session, owner), { messageId: second.id, at: second.createdAt })
  assert.ok(reads > 0)
})

test('订单数字命中后仍须核实语义、原始标点、角色与分句归属', () => {
  const { append, check } = fixture()
  const yes = '撤回 ' + a + ' 的退款申请'
  append(yes, { role: 'operator' })
  append(yes, { caseInfo: { humanOnly: true } })
  append(yes, { phoneControl: true })
  append(yes, { attachments: [{ name: 'note', mime: 'text/plain', url: '' }] })
  append('不撤回 ' + a + ' 的退款申请')
  append('撤回 ' + a + ' 的退款申请吗？')
  append('撤回 SC2026 0518 的退款申请')
  append('撤回 ' + b + ' 的退款申请，保留 ' + a + ' 的退款申请')
  check()
  const chosen = append('请保留 ' + b + ' 的退款申请，撤回 ' + a + ' 的退款申请')
  check(chosen)
  for (const word of [
    'ＳＣ２０２６０５１８',
    'ＳＣ２０２６０５１⑧',
    'sc20260518',
    'S C 20260518',
    'SC 20260518',
  ]) {
    chosen.text = '请撤回 ' + word + ' 的退款申请'
    check(chosen)
  }
})

test('费用授权、退款申请和多任务员工视图各自定位，不能将另一单的保留条款当作撤回', () => {
  const { state, owner, session, task, append } = fixture()
  owner.feeQuote = { messageId: 'quote', replyId: 'reply', taskId: 'query', revision: '1' }
  const origin = append('退款 ' + b)
  const other: Intent = { ...owner, id: 'other', messageId: origin.id, entities: { orderId: b } }
  session.intents.push(other)
  const sibling: Task = { ...task, id: 't2', intentId: other.id, input: { orderId: b } }
  state.tasks.push(sibling)
  const withdrawn = append('撤回 ' + b + ' 的退款申请')
  const fee = append('撤回 ' + a + ' 的手续费授权，保留 ' + b + ' 的手续费授权')
  const before = structuredClone(session)
  assert.equal(refundRefusal(state, session, owner), undefined)
  assert.equal(withdrawnAfter(state, session, owner, 0, 'order.refund', false), undefined)
  assert.equal(withdrawnAfter(state, session, owner, 0, 'order.refund', true), 'withdrawn')
  assert.equal(withdrawnAfter(state, session, other, 1, 'order.refund', true), 'application')
  const [row, second] = staffFeeTasks(state, state.tasks)
  assert.equal(row.feeAuthorizationWithdrawn, true)
  assert.equal(row.refundWithdrawalSource, undefined)
  assert.deepEqual(second.refundWithdrawalSource, { messageId: withdrawn.id, at: withdrawn.createdAt })
  assert.equal(second.feeAuthorizationWithdrawn, undefined)
  assert.deepEqual(session, before)
  fee.text = '撤回 ' + b + ' 的手续费授权，保留 ' + a + ' 的手续费授权'
  assert.equal(withdrawnAfter(state, session, owner, 0, 'order.refund', true), undefined)
  assert.equal(staffFeeTasks(state, state.tasks)[0].feeAuthorizationWithdrawn, undefined)
})
