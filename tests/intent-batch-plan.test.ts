// Direct planner-level contract tests for batch pronouns. These run planTurn
// against seeded sessions (no HTTP/store) and assert the expansion evidence
// produced on the real planning path: target order ids, resolved clauses,
// approval flags and the source message binding. They also lock the reject
// paths so a batch turn cannot silently emit competing writes.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Intent, Session } from '../shared.ts'
import { seed } from '../server/seed.ts'
import { planTurn } from '../server/intent.ts'
import {
  batchOrderInput,
  hasActiveBatchWrite,
  parseBatchReference,
  recentOrderIds,
  resolveBatchOrders,
  type BatchReference,
} from '../server/batchReference.ts'

const ORDER = (i: number) => 'SC2026' + String(518 + i).padStart(4, '0')
let sequence = 0

function priorQuery(orderId: string): Intent {
  return {
    id: 'prior-' + ++sequence,
    type: 'order.query',
    ruleId: 'order.query',
    capabilityId: 'order.query',
    messageId: 'prior-msg-' + sequence,
    status: 'completed',
    confidence: 0.9,
    revision: 1,
    risk: 'low',
    entities: { orderId },
    createdAt: sequence,
  }
}

function activeWrite(orderId: string, messageId: string): Intent {
  return {
    id: 'active-' + ++sequence,
    type: 'order.refund',
    ruleId: 'order.refund',
    capabilityId: 'order.refund',
    messageId,
    status: 'waiting_approval',
    confidence: 0.9,
    revision: 1,
    risk: 'high',
    entities: { orderId },
    createdAt: 999,
    orderAttempt: {
      ordinal: 1,
      taskId: 'active-task',
      operation: 'order.refund',
      capabilityId: 'order.refund',
      ruleId: 'order.refund',
      messageId,
    },
  }
}

function sessionFor(orders: string[], text: string, contention?: string): Session {
  const prior = orders.map(priorQuery)
  const messages = prior.map((intent, i) => ({
    id: intent.messageId!,
    role: 'user' as const,
    text: '查订单 ' + orders[i],
    createdAt: i,
  }))
  messages.push({ id: 'batch-msg', role: 'user' as const, text, createdAt: orders.length })
  const intents = [...prior]
  if (contention) intents.push(activeWrite(contention, prior[0].messageId!))
  return {
    id: 'batch-plan-session',
    name: '',
    agentId: 'mia',
    channel: 'chat',
    status: 'active',
    messages,
    intents,
    createdAt: 0,
    updatedAt: orders.length,
  }
}

function plan(orders: string[], text: string, contention?: string) {
  const state = seed(false)
  const session = sessionFor(orders, text, contention)
  state.sessions = [session]
  return planTurn(state, 'mia', text, session)
}

test('共享指代展开为逐笔写计划，证据与原话血缘一致', () => {
  const orders = [ORDER(0), ORDER(1), ORDER(2)]
  const plans = plan(orders, '那三笔都取消')
  assert.equal(plans.length, 3)
  for (const [i, item] of plans.entries()) {
    const intent = item.intent
    assert.equal(intent.status, 'matched')
    assert.equal(intent.entities.orderId, orders[i])
    assert.deepEqual(
      item.calls.map((call) => [call.id, call.approval]),
      [['order.cancel', true]],
    )
    const expansion = intent.batchExpansion!
    assert.equal(expansion.sourceText, '那三笔都取消')
    assert.equal(expansion.sourceMessageId, 'batch-msg')
    assert.equal(expansion.operation, 'order.cancel')
    assert.equal(expansion.orderId, orders[i])
    assert.equal(expansion.resolvedClause, batchOrderInput('order.cancel', orders[i]))
    assert.equal(item.model, undefined)
    assert.equal(item.handoff, undefined)
  }
})

test('剩下/其余类指代覆盖全部近期已识别订单', () => {
  const orders = [ORDER(0), ORDER(1), ORDER(2), ORDER(3)]
  const plans = plan(orders, '剩下的都取消')
  assert.equal(plans.length, 4)
  for (const item of plans) {
    assert.equal(item.intent.status, 'matched')
    assert.equal(item.calls[0].id, 'order.cancel')
    assert.equal(item.intent.batchExpansion?.operation, 'order.cancel')
  }
})

test('退款与取消混在同一批量指代里时停在澄清，不产生工具调用', () => {
  const plans = plan([ORDER(0), ORDER(1)], '那两笔退款和取消订单都办了')
  assert.equal(plans.length, 1)
  assert.equal(plans[0].intent.status, 'missing')
  assert.equal(plans[0].calls.length, 0)
  assert.match(plans[0].intent.reason ?? '', /取消订单还是申请退款/)
  assert.equal(parseBatchReference('那两笔退款和取消订单都办了'), 'ambiguous-operation')
})

test('已有在途申请时批量重提被拦下，不生成同单或跨业务竞争写', () => {
  const orders = [ORDER(0), ORDER(1)]
  const session = sessionFor(orders, '那两笔都退款', ORDER(0))
  assert.equal(hasActiveBatchWrite(session, ORDER(0)), true)
  assert.equal(hasActiveBatchWrite(session, ORDER(1)), false)
  const plans = plan(orders, '那两笔都退款', ORDER(0))
  assert.equal(plans.length, 1)
  assert.equal(plans[0].intent.status, 'missing')
  assert.equal(plans[0].calls.length, 0)
  assert.match(plans[0].intent.reason ?? '', /已有尚未结束的申请/)
})

test('批量目标按最近识别顺序取末尾 N 笔，排除追问与失效假设', () => {
  const session = sessionFor([ORDER(0), ORDER(1)], '那两笔都取消')
  session.intents.push(
    {
      ...activeWrite(ORDER(1), 'prior-msg-2'),
      type: 'order.query',
      inquiryFor: 'order.refund',
      status: 'completed',
    },
    { ...priorQuery('SC20260520'), status: 'provisional' },
  )
  assert.deepEqual(recentOrderIds(session), [ORDER(0), ORDER(1)])
  const counted = parseBatchReference('那两笔都取消') as BatchReference
  assert.deepEqual(resolveBatchOrders(session, counted), [ORDER(0), ORDER(1)])
  const remaining = parseBatchReference('剩下的都取消') as BatchReference
  assert.deepEqual(resolveBatchOrders(session, remaining), [ORDER(0), ORDER(1)])
})
