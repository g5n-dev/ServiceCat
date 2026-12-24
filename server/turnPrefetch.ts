import { needsApproval } from '../capabilityRules.ts'
import type { Policy, Session, State, Task } from '../shared.ts'
import type { Plan } from './intentPlan.ts'
import { agentAnswer } from './knowledgeQuery.ts'
import { orderAction } from './taskPlan.ts'
import type { prepare } from './tools.ts'

export function functionInput(plan: Plan, text: string) {
  return { text: plan.inputText || text, intent: plan.intent.type, ...plan.intent.entities }
}

// Only independent roots qualify. An approval, timer or upstream result is
// a real execution boundary even when the downstream step is read-only.
export function directStep({ intent, calls: [first] }: Plan) {
  return !intent.parentIntentId && first && !first.approval && !first.waitMs ? first : undefined
}

export function allowsPrefetch(state: State, policy: Policy, plan: Plan) {
  return policy.allowPredict && state.rules.find((r) => r.id === plan.intent.ruleId)?.prefetch !== false
}

export function localRead(state: State, policy: Policy, plan: Plan) {
  const first = directStep(plan)
  if (!first || !allowsPrefetch(state, policy, plan)) return
  const cap = state.capabilities.find((item) => item.id === first.id)
  if (!cap?.enabled || cap.kind !== 'builtin' || needsApproval(cap)) return
  if (['order.query', 'logistics.query', 'knowledge.query'].includes(cap.id)) return cap.id
}

// Never serialize snapshots on the provisional intent, journal or trace.
// The live worker, after preflight, is the only consumer of their values.
export type Preparation = {
  capabilityId: string
  inputKey: string
  expires: number
  partial: boolean
  used: boolean
  current: () => boolean
  value:
    | { kind: 'order'; result: ReturnType<typeof orderAction>; preview: { orderId: string; status: string } }
    | { kind: 'note'; note: string }
    | { kind: 'binding'; request: ReturnType<typeof prepare> }
}

type Input = Pick<Task, 'capabilityId' | 'input'>

function identity({ capabilityId, input }: Input) {
  return {
    capabilityId,
    inputKey: JSON.stringify(input),
    expires: Date.now() + 5000,
    partial: false,
    used: false,
  }
}

export function bindRequest(job: Task, request: ReturnType<typeof prepare>): Preparation {
  // The job fingerprint covers both capability and connection configuration.
  return { ...identity(job), current: () => true, value: { kind: 'binding', request } }
}

export function currentRead(read: Preparation | undefined, job: Input) {
  if (
    read &&
    !read.used &&
    Date.now() < read.expires &&
    read.capabilityId === job.capabilityId &&
    read.inputKey === JSON.stringify(job.input) &&
    read.current()
  )
    return read
}

export function prefetch(
  state: State,
  policy: Policy,
  session: Session,
  plans: Plan[],
  text: string,
  draft?: Map<Plan, Preparation>,
) {
  const reads = new Map<Plan, Preparation>()
  if (!policy.allowPredict) return reads
  const agent = state.agents.find((a) => a.id === session.agentId)
  if (!agent?.enabled) return reads
  const orders = () => (session.simulation?.sandbox ? (session.sandboxOrders ?? state.orders) : state.orders)
  for (const plan of plans) {
    const capabilityId = localRead(state, policy, plan)
    if (!capabilityId || plan.intent.status !== 'matched') continue
    const job = { capabilityId, input: functionInput(plan, text) }
    const prior = draft && [...draft.values()].find((read) => currentRead(read, job))
    if (prior) {
      reads.set(plan, { ...prior, partial: true })
      continue
    }
    if (capabilityId === 'knowledge.query') {
      // Publications and suspensions still take precedence at dispatch.
      const notes = agent.knowledge
      const note = agentAnswer(job.input.text, notes)
      if (note)
        reads.set(plan, {
          ...identity(job),
          current: () => state.agents.find((a) => a.id === session.agentId)?.knowledge === notes,
          value: { kind: 'note', note },
        })
      continue
    }
    const index = orders()?.findIndex((order) => order.id === plan.intent.entities.orderId) ?? -1
    const order = orders()?.[index]
    if (!order) continue
    const { id, status, address } = order
    const result = orderAction([order], job)
    reads.set(plan, {
      ...identity(job),
      current: () => {
        const live = orders()?.[index]
        return live?.id === id && live.status === status && live.address === address
      },
      value: { kind: 'order', result, preview: { orderId: id, status } },
    })
  }
  return reads
}
