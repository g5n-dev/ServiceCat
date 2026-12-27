import { randomUUID } from 'node:crypto'
import type { FlowTrace } from '../flowRules.ts'
import type { Intent } from '../routing.ts'
import type { State } from '../shared.ts'

export type Step = { id: string; approval: boolean; waitMs: number }
export type Plan = {
  intent: Intent
  reused?: true
  inputText?: string
  inheritedCondition?: true
  steps: string[]
  calls: Step[]
  waitMs: number
  reply?: string
  replyStep?: number
  externalOrder?: { id: string; operation: NonNullable<import('../execution.ts').Task['orderOperation']> }
  replyPolicy?: FlowTrace['replyPolicy']
  replyNodeId?: string
  model?: string
  handoff?: string
  nodeIds?: string[]
  edgeIds?: string[]
  conditions?: FlowTrace['conditions']
}

// Compare policies with the same eligibility rule used for the first
// partial hypothesis. Receipt reads have no order-book preview, even
// when a DSL wait keeps their order.query step in the plan.
export function predictionMode(state: State, plan: Plan, allowed: boolean) {
  if (!allowed || plan.intent.inquiryFor || !plan.calls.length) return
  const read = plan.calls.find(
    (step) => !step.approval && (step.id === 'order.query' || step.id === 'logistics.query'),
  )
  return read && state.capabilities.some((c) => c.id === read.id && c.kind === 'builtin') ? 'order' : 'plan'
}

export function inactivePlan(reason: string, status: 'blocked' | 'unknown' = 'blocked'): Plan[] {
  return [
    {
      intent: {
        id: randomUUID(),
        type: 'unknown',
        confidence: 0,
        createdAt: Date.now(),
        revision: 1,
        entities: {},
        risk: 'low',
        status,
        reason,
      },
      steps: [reason],
      calls: [],
      waitMs: 0,
      reply: reason,
    },
  ]
}

// A missing plan asks the customer to supply more information. The runtime
// renders phraseDefaults.missing ('{reason}'), so the concrete reason is
// shown instead of a generic blocked message.
export function missingPlan(reason: string): Plan[] {
  return [
    {
      intent: {
        id: randomUUID(),
        type: 'unknown',
        confidence: 0,
        createdAt: Date.now(),
        revision: 1,
        entities: {},
        risk: 'low',
        status: 'missing',
        reason,
      },
      steps: [reason],
      calls: [],
      waitMs: 0,
      reply: reason,
    },
  ]
}

// Batch checks, simulations and live turns must agree on whether a model
// may run. A tool result always owns the response for its own intent.
export function turnModelPlan(
  plans: Plan[],
  text: string,
  hasChat: boolean,
  controlled = plans.some(
    (p) =>
      p.intent.inquiryFor ||
      p.calls.length ||
      p.handoff !== undefined ||
      p.intent.status === 'blocked' ||
      p.intent.status === 'missing' ||
      (p.reply && p.model === undefined) ||
      p.intent.topic?.action === 'boundary' ||
      p.intent.topic?.action === 'redirect',
  ),
) {
  const explicit = plans.filter(
    (p) =>
      p.model !== undefined && p.intent.status === 'matched' && !p.calls.length && p.handoff === undefined,
  )
  const node = explicit[0] ?? (!controlled && hasChat ? plans[0] : undefined)
  if (!node) return
  if (!controlled) return { node }

  // Only the planner's independent knowledge clause is safe to send alongside
  // a business operation. Topic-scoped siblings may share the same input.
  const input = node.inputText?.trim()
  if (
    explicit.length === 1 &&
    node.intent.type === 'knowledge.query' &&
    input &&
    input !== text.trim() &&
    !plans.some(
      (p) =>
        p !== node &&
        (p.handoff !== undefined ||
          p.calls.some((c) => c.id === 'human.transfer') ||
          p.intent.status === 'blocked' ||
          p.inputText?.trim() === input ||
          Object.values(p.intent.entities).some((value) => value && input.includes(value))),
    )
  )
    return { node, input }
  return { node, error: '无法隔离本次请求的模型输入，请分开提问。' }
}
