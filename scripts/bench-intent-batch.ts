// Batch-pronoun planning benchmark.
//
// Every timed turn goes through the real planner: planTurn → planUnscoped →
// parseBatchReference → resolveBatchOrders → per-target planTurn. The
// benchmark does not call the batch helpers in isolation: assertions check
// the produced plans' expansion evidence (batchExpansion), resolved clauses,
// approval flags and target order ids, so the load cannot degenerate into an
// empty planning call.
//
// Scenarios:
//  - counted/remaining expansion: a shared pronoun fans out to one approved
//    write per resolved order.
//  - ambiguous-operation: refund and cancel in the same clause must stop at
//    a clarification plan with zero tool calls.
//  - in-flight contention: an unfinished application on one target blocks
//    the whole batch with zero new calls.
//  - history scale: vary the number of prior intents while keeping the fan-
//    out bounded to two targets, to measure history-size cost separately.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import type { Intent, Session } from '../shared.ts'
import { seed } from '../server/seed.ts'
import { planTurn } from '../server/intent.ts'
import {
  batchOrderInput,
  parseBatchReference,
  resolveBatchOrders,
  type BatchReference,
} from '../server/batchReference.ts'
import { latency } from './bench-stats.ts'

const AGENT = 'mia'
const ORDER = (i: number) => 'SC2026' + String(518 + i).padStart(4, '0')
const WARMUP = 5
const RUNS = 30

type Operation = NonNullable<BatchReference['operation']>

interface Scenario {
  name: string
  prior: number
  text: string
  expect: 'expand' | 'reject'
  operation?: Operation
  targets?: number
  contend?: boolean
}

const scenarios: Scenario[] = [
  { name: 'counted-refund', prior: 2, text: '那两笔都退款', expect: 'expand', operation: 'order.refund', targets: 2 },
  { name: 'counted-cancel', prior: 3, text: '那三笔都取消', expect: 'expand', operation: 'order.cancel', targets: 3 },
  { name: 'remaining-cancel', prior: 4, text: '剩下的都取消', expect: 'expand', operation: 'order.cancel', targets: 4 },
  { name: 'ambiguous-operation', prior: 2, text: '那两笔退款和取消订单都办了', expect: 'reject' },
  { name: 'in-flight-contention', prior: 2, text: '那两笔都退款', expect: 'reject', contend: true },
]

function priorIntent(orderId: string, index: number): Intent {
  return {
    id: 'prior-' + index,
    type: 'order.query',
    ruleId: 'order.query',
    capabilityId: 'order.query',
    messageId: 'prior-msg-' + index,
    status: 'completed',
    confidence: 0.9,
    revision: 1,
    risk: 'low',
    entities: { orderId },
    createdAt: index,
  }
}

function activeContention(orderId: string, messageId: string): Intent {
  return {
    id: 'contend',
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
      taskId: 'contend-task',
      operation: 'order.refund',
      capabilityId: 'order.refund',
      ruleId: 'order.refund',
      messageId,
    },
  }
}

function buildSession(scenario: Scenario): Session {
  const prior = Array.from({ length: scenario.prior }, (_, i) => priorIntent(ORDER(i), i))
  const messages = prior.map((intent, i) => ({
    id: intent.messageId!,
    role: 'user' as const,
    text: '查订单 ' + ORDER(i),
    createdAt: i,
  }))
  messages.push({ id: 'batch-msg', role: 'user' as const, text: scenario.text, createdAt: scenario.prior })
  const intents = [...prior]
  if (scenario.contend) intents.push(activeContention(ORDER(0), prior[0].messageId!))
  return {
    id: 'batch-session',
    name: '',
    agentId: AGENT,
    channel: 'chat',
    status: 'active',
    messages,
    intents,
    createdAt: 0,
    updatedAt: scenario.prior,
  }
}

function assertExpand(scenario: Scenario, plans: ReturnType<typeof planTurn>) {
  assert.equal(plans.length, scenario.targets, scenario.name + ': plan count')
  const seen = new Set<string>()
  for (const plan of plans) {
    const intent = plan.intent
    assert.equal(intent.status, 'matched', scenario.name + ': status')
    assert.equal(intent.entities.orderId, intent.batchExpansion?.orderId, scenario.name + ': orderId/expansion match')
    assert.ok(intent.entities.orderId, scenario.name + ': orderId present')
    assert.equal(plan.calls.length, 1, scenario.name + ': one write call')
    assert.equal(plan.calls[0].id, scenario.operation, scenario.name + ': write capability')
    assert.equal(plan.calls[0].approval, true, scenario.name + ': write approved')
    assert.equal(plan.model, undefined, scenario.name + ': no model step')
    assert.equal(plan.handoff, undefined, scenario.name + ': no handoff step')
    const expansion = intent.batchExpansion!
    assert.equal(expansion.sourceText, scenario.text, scenario.name + ': source text')
    assert.equal(expansion.operation, scenario.operation, scenario.name + ': operation')
    assert.equal(expansion.resolvedClause, batchOrderInput(scenario.operation!, intent.entities.orderId), scenario.name + ': resolved clause')
    assert.equal(expansion.sourceMessageId, 'batch-msg', scenario.name + ': source message')
    seen.add(intent.entities.orderId)
  }
  assert.equal(seen.size, scenario.targets, scenario.name + ': distinct targets')
}

function assertReject(scenario: Scenario, plans: ReturnType<typeof planTurn>) {
  assert.equal(plans.length, 1, scenario.name + ': single clarification plan')
  assert.equal(plans[0].intent.status, 'missing', scenario.name + ': blocked as missing')
  assert.equal(plans[0].calls.length, 0, scenario.name + ': zero tool calls')
  assert.equal(plans[0].model, undefined, scenario.name + ': no model step')
  assert.equal(plans[0].handoff, undefined, scenario.name + ': no handoff step')
  assert.ok(plans[0].intent.reason, scenario.name + ': carries a reason')
}

function assertSentinels(scenario: Scenario, plans: ReturnType<typeof planTurn>) {
  // Direct helper classification must agree with the planner outcome.
  const parsed = parseBatchReference(scenario.text)
  if (scenario.expect === 'reject') {
    assertReject(scenario, plans)
    if (scenario.contend) {
      assert.ok(typeof parsed === 'object' && parsed.scope, scenario.name + ': pronoun parsed')
    } else {
      assert.equal(parsed, 'ambiguous-operation', scenario.name + ': ambiguous classification')
    }
  } else {
    assert.ok(typeof parsed === 'object', scenario.name + ': parsed as batch reference')
    const reference = parsed as BatchReference
    const session = buildSession(scenario)
    const targets = resolveBatchOrders(session, reference)
    assert.equal(targets?.length, scenario.targets, scenario.name + ': resolved targets')
    assertExpand(scenario, plans)
  }
}

function runScenario(scenario: Scenario) {
  // Warmup outside the timed section.
  for (let i = 0; i < WARMUP; i++) {
    const state = seed(false)
    const session = buildSession(scenario)
    state.sessions = [session]
    planTurn(state, AGENT, scenario.text, session)
  }
  const times: number[] = []
  let plans = 0
  for (let i = 0; i < RUNS; i++) {
    const state = seed(false)
    const session = buildSession(scenario)
    state.sessions = [session]
    const start = performance.now()
    const result = planTurn(state, AGENT, scenario.text, session)
    times.push(performance.now() - start)
    plans += result.length
    assertSentinels(scenario, result)
    // Planning must stay read-only against the task journal and order book.
    assert.equal(state.tasks.length, 0, scenario.name + ': no tasks created by planning')
  }
  const elapsedMs = times.reduce((sum, value) => sum + value, 0)
  const elapsedSec = elapsedMs / 1000
  console.log(
    JSON.stringify({
      name: scenario.name,
      turns: RUNS,
      plans,
      ...latency(times),
      throughput: {
        turnsPerSec: +(RUNS / elapsedSec).toFixed(1),
        plansPerSec: +(plans / elapsedSec).toFixed(1),
      },
    }),
  )
}

for (const scenario of scenarios) runScenario(scenario)

// History scale: keep the fan-out at two targets and grow the prior intent
// history to expose per-turn history scanning cost independent of expansion.
for (const history of [5, 50, 200]) {
  const historyScenario: Scenario = {
    name: 'history-scale-' + history,
    prior: history,
    text: '那两笔都取消',
    expect: 'expand',
    operation: 'order.cancel',
    targets: 2,
  }
  const makeState = () => {
    const state = seed(false)
    const session = buildSession(historyScenario)
    state.sessions = [session]
    return state
  }
  for (let i = 0; i < WARMUP; i++) {
    const state = makeState()
    planTurn(state, AGENT, historyScenario.text, state.sessions[0])
  }
  const times: number[] = []
  let plans = 0
  for (let i = 0; i < RUNS; i++) {
    const state = makeState()
    const session = state.sessions[0]
    const start = performance.now()
    const result = planTurn(state, AGENT, historyScenario.text, session)
    times.push(performance.now() - start)
    plans += result.length
    assertExpand(historyScenario, result)
    assert.equal(state.tasks.length, 0)
  }
  const elapsedSec = times.reduce((sum, v) => sum + v, 0) / 1000
  console.log(
    JSON.stringify({
      name: historyScenario.name,
      history,
      turns: RUNS,
      plans,
      ...latency(times),
      throughput: {
        turnsPerSec: +(RUNS / elapsedSec).toFixed(1),
        plansPerSec: +(plans / elapsedSec).toFixed(1),
      },
    }),
  )
}
