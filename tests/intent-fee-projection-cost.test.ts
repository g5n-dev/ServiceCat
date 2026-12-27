import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Intent, Message, Session, Task } from '../shared.ts'
import { staffFeeTasks } from '../server/feeAuthorization.ts'
import { seed } from '../server/seed.ts'

const a = 'SC20260518'
const b = 'SC20260519'
function fixture() {
  const state = structuredClone(seed(false))
  const base = state.rules.find((r) => r.type === 'order.refund')!
  const alias = { ...base, id: 'custom', type: 'credit.return', keywords: ['办理返款'] }
  state.rules.push(alias)
  state.sessions = []
  state.tasks = []
  function create(id: string) {
    const session: Session = {
      id,
      name: '',
      agentId: 'mia',
      channel: 'chat',
      status: 'active',
      intents: [],
      messages: [],
      createdAt: 0,
      updatedAt: 0,
    }
    state.sessions.push(session)
    function say(text: string, extra: Partial<Message> = {}) {
      const n = session.messages.length
      const m: Message = { id: id + '-m' + n, role: 'user', text, createdAt: n, ...extra }
      session.messages.push(m)
      return m
    }
    function request(orderId: string, rule = base) {
      const m = say((rule === base ? '退款 ' : '办理返款 ') + orderId)
      const i: Intent = {
        id: m.id + '-i',
        messageId: m.id,
        type: rule.type,
        ruleId: rule.id,
        entities: { orderId },
        createdAt: m.createdAt,
        status: 'waiting_approval',
        risk: 'high',
        confidence: 1,
        revision: 1,
        feeQuote: { messageId: 'q', replyId: 'r', taskId: 'p', revision: '1' },
      }
      session.intents.push(i)
      const task: Task = {
        id: m.id + '-t',
        intentId: i.id,
        sessionId: id,
        capabilityId: 'order.refund',
        orderOperation: 'order.refund',
        input: { orderId },
        createdAt: m.createdAt,
        updatedAt: m.createdAt,
        attempts: 0,
        status: 'waiting_approval',
      }
      state.tasks.push(task)
      return task
    }
    return { session, say, request }
  }
  const project = (tasks = state.tasks) => staffFeeTasks(state, tasks)
  return { state, create, alias, project }
}
const source = (m: Message) => ({ messageId: m.id, at: m.createdAt })

test('同批多会话只排除各自的异单，混排增量和全量保留各自第一条有效原话', () => {
  const { state, create, alias, project } = fixture()
  const one = create('left'),
    two = create('right')
  const first = one.request(a, alias),
    other = one.request(b, alias),
    foreign = two.request(a, alias)
  for (let k = 0; k < 80; k++) {
    const digits = String(20260600 + k)
    one.say(
      '撤回办理返款 ' +
        (k % 2
          ? 'SC' + digits
          : 'ＳＣ' + digits.replace(/\d/g, (x) => String.fromCharCode(x.charCodeAt(0) + 65248))),
    )
  }
  two.say('撤回办理返款 ' + b)
  const own = one.say('撤回办理返款 ' + a)
  const second = one.say('撤回办理返款 ＳＣ２０２６０５１⑨')
  const rows = [other, foreign, first, first]
  const original = structuredClone(state)
  let reads = 0
  const rules = state.rules
  Object.defineProperty(state, 'rules', {
    get() {
      reads++
      return rules
    },
  })
  const result = project(rows)
  assert.equal(reads, 2)
  assert.deepEqual(
    result.map((t) => t.refundWithdrawalSource),
    [source(second), undefined, source(own), source(own)],
  )
  assert.equal(result[1], foreign)
  assert.deepEqual(project([first]), [result[2]])
  assert.deepEqual(project([other]), [result[0]])
  assert.deepEqual(state, original)
})

test('交替重复撤回只解析两种短语，每次仍按本意图发起位置选首条并即时反映原文与别名变更', () => {
  const { state, create, alias, project } = fixture()
  const { say, request } = create('repeat')
  const early = request(a, alias)
  const phrase = '撤回办理返款 ' + a
  const before = say(phrase)
  const later = request(a, alias)
  const another = request(b, alias)
  const middle = say('撤回办理返款 ' + b)
  const after = say(phrase)
  for (let k = 0; k < 60; k++) say('撤回办理返款 ' + (k % 2 ? a : b))
  let reads = 0
  const rules = state.rules
  Object.defineProperty(state, 'rules', {
    get() {
      reads++
      return rules
    },
  })
  assert.deepEqual(
    project([early, later, another]).map((t) => t.refundWithdrawalSource),
    [source(before), source(after), source(middle)],
  )
  assert.equal(reads, 2)
  before.text = '你好'
  assert.deepEqual(project([early])[0].refundWithdrawalSource, source(after))
  alias.keywords[0] = '另一个服务'
  assert.ok(project().every((t) => t.refundWithdrawalSource === undefined))
  alias.keywords[0] = '办理返款'
  assert.deepEqual(project([later])[0].refundWithdrawalSource, source(after))
})

test('增量投影仍核对隐藏的同单申请，重复费用原话逐条应用消息关联和历史缺口', () => {
  const { create, project } = fixture()
  const { say, request } = create('linked')
  const first = request(a),
    second = request(a)
  const phrase = '撤回 ' + a + ' 的手续费授权'
  say(phrase)
  assert.equal(project([first])[0], first)
  second.status = 'cancelled'
  assert.equal(project([first])[0].feeAuthorizationUnverified, true)
  say('请撤回 ' + b + ' 的退款申请')
  const choice = say(phrase, {
    caseInfo: { feeClarification: { operation: 'order.refund', orderId: a, intentId: first.intentId } },
  })
  assert.equal(project([first])[0].feeAuthorizationWithdrawn, true)
  choice.caseInfo!.feeClarification!.intentId = second.intentId
  assert.equal(project([first])[0].feeAuthorizationUnverified, true)
  assert.equal(project([second])[0], second)
})

test('非标准所有者、拆号、人工作答和否定不能给同组其他申请制造证据', () => {
  const { create, project } = fixture()
  const { say, request } = create('guard')
  const target = request(a),
    legacy = request('SC123')
  const same = '撤回 ' + a + ' 的退款申请'
  say(same, { caseInfo: { humanOnly: true } })
  say(same, { role: 'operator' })
  say('不要' + same)
  say('撤回 SC2026 0518 的退款申请')
  say('撤回 ' + a + ' 的退款申请吗？')
  const tooLate = request(b)
  tooLate.attempts = 1
  say('撤回 ' + b + ' 的退款申请')
  assert.deepEqual(project(), [target, legacy, tooLate])
  const valid = say('请保留 ' + b + ' 的退款申请，撤回 S C 20260518 的退款申请')
  assert.deepEqual(project()[0].refundWithdrawalSource, source(valid))
  assert.equal(project()[1], legacy)
})
