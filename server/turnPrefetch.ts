import { needsApproval } from '../capabilityRules.ts'
import { transcriptKey } from '../speech.ts'
import type { Intent, Policy, Session, State, Task } from '../shared.ts'
import type { TurnCall, TurnCallHistory } from '../routing.ts'
import type { Plan } from './intentPlan.ts'
import { dialogueAct, orderNumbers } from './intent.ts'
import { agentAnswer } from './knowledgeQuery.ts'
import { orderAction } from './taskPlan.ts'
import type { prepare } from './tools.ts'
import { closeHistory, elapsed, record } from './turnTrace.ts'

export function functionInput(plan: Plan, text: string) {
  return {
    text: plan.inputText || text,
    intent: plan.intent.type,
    ...plan.intent.entities,
    ...(plan.intent.batchExpansion && {
      batchGroupId: plan.intent.batchExpansion.groupId,
      resolvedClause: plan.intent.batchExpansion.resolvedClause,
    }),
  }
}

export function directStep({ intent, calls: [first] }: Plan) {
  return !intent.parentIntentId && first && !first.approval && !first.waitMs ? first : undefined
}

export function allowsPrefetch(state: State, policy: Policy, plan: Plan) {
  return policy.allowPredict && state.rules.find((r) => r.id === plan.intent.ruleId)?.prefetch !== false
}

function permittedRead(state: State, policy: Policy, plan: Plan) {
  const first = plan.calls[0]
  if (
    !first ||
    first.approval ||
    plan.intent.inquiryFor ||
    plan.intent.parentIntentId ||
    !allowsPrefetch(state, policy, plan)
  )
    return
  const cap = state.capabilities.find((item) => item.id === first.id)
  if (!cap?.enabled || cap.kind !== 'builtin' || needsApproval(cap)) return
  if (['order.query', 'logistics.query', 'knowledge.query'].includes(cap.id)) return cap.id
}

export function localRead(state: State, policy: Policy, plan: Plan) {
  if (!plan.calls[0]?.waitMs) return permittedRead(state, policy, plan)
}

// A wait step delays dispatch, not the read-only status preview. Never
// cache its result for execution or expose a receipt as shipping data.
export function canPreviewWaitingOrder(state: State, policy: Policy, plans: Plan[], text: string) {
  const first = plans[0]
  return (
    plans.length === 1 &&
    !!first.calls[0]?.waitMs &&
    first.intent.status === 'matched' &&
    (first.intent.type === 'order.query' || first.intent.type === 'logistics.query') &&
    first.intent.type === permittedRead(state, policy, first) &&
    explicitOrderRead(first, text)
  )
}

// The planner may infer an order from context. Speculative replies require
// exactly one explicit identifier and no hint of a second, sensitive action.
export function explicitOrderRead(plan: Plan, text: string) {
  const ids = orderNumbers(text)
  return (
    ids.length === 1 &&
    ids[0] === plan.intent.entities.orderId &&
    !/取消|撤单|改址|地址|退款|退货|支付|cancel|refund|address/i.test(text)
  )
}

function canDraft(state: State, plan: Plan, capabilityId: string, text: string) {
  const { intent } = plan
  return (
    (capabilityId === 'order.query' || capabilityId === 'logistics.query') &&
    intent.type === capabilityId &&
    intent.risk === 'low' &&
    !intent.disambiguation &&
    !intent.reviewSupport &&
    plan.calls.length === 1 &&
    !plan.waitMs &&
    !plan.reply &&
    plan.model === undefined &&
    plan.handoff === undefined &&
    dialogueAct(text, state.interruption) === 'normal' &&
    explicitOrderRead(plan, text)
  )
}

const ttl = 5000
// Only the owner of the live utterance can transfer this private snapshot.
// It is never sent to a browser, saved in an intent or provided to a model.
export type VoiceRead = { trace: TurnCallHistory; read: Preparation }
// Only 'call' may be serialized. Keep shallow input references for equality
// rather than duplicating arbitrarily long transcripts in every cache key.
export type Preparation = {
  call: TurnCall
  input: Task['input']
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

function identity(job: Input, call: TurnCall) {
  return {
    call,
    input: { ...job.input },
    expires: Date.now() + ttl,
    partial: false,
    used: false,
  }
}

export function bindRequest(
  job: Task,
  request: ReturnType<typeof prepare>,
  revision: number,
  started: number,
): Preparation {
  // The job fingerprint covers both capability and connection configuration.
  return {
    ...identity(job, {
      capabilityId: job.capabilityId,
      phase: 'binding',
      outcome: 'prepared',
      taskId: job.id,
      revision,
      durationMs: elapsed(started),
    }),
    current: () => true,
    value: { kind: 'binding', request },
  }
}

function sameInput(read: Preparation, job: Input) {
  const keys = Object.keys(read.input)
  return (
    read.call.capabilityId === job.capabilityId &&
    keys.length === Object.keys(job.input).length &&
    keys.every((key) => read.input[key] === job.input[key])
  )
}

// ASR commonly adds punctuation on finalization. Rebind only the private
// copy of an eligible reply. Dispatch still compares every exact job field.
function matchesFrame(read: Preparation, job: Input, candidate: boolean) {
  if (read.call.replyCandidate) {
    if (!candidate) return false
    if (read.input.text !== job.input.text) {
      if (transcriptKey(String(read.input.text)) !== transcriptKey(String(job.input.text))) return false
      read.input = { ...read.input, text: job.input.text }
    }
  }
  return sameInput(read, job)
}

export function currentRead(read: Preparation | undefined, job: Input) {
  if (read && !read.used) {
    if (Date.now() < read.expires && sameInput(read, job) && read.current()) return read
    read.call.outcome = 'stale'
  }
}

// At most 128 active hypotheses per runtime, each bounded by the eight-intent
// planner. Evict idle results too, even if there is no follow-up utterance.
export function draftCache() {
  const active = new Map<Intent, Preparation[]>()
  let timer: NodeJS.Timeout | undefined
  function prune() {
    timer = undefined
    const now = Date.now()
    // Revisions borrow their original expiry. The newest draft may therefore
    // contain the oldest read, and one draft may have several expiry times.
    let next = Infinity
    for (const [intent, reads] of active) {
      const live = reads.filter((read) => read.expires > now)
      if (!live.length) active.delete(intent)
      else {
        if (live.length !== reads.length) active.set(intent, live)
        for (const read of live) next = Math.min(next, read.expires)
      }
    }
    if (Number.isFinite(next)) timer = setTimeout(prune, next - now).unref()
  }
  return {
    peek(draft?: Intent) {
      return draft && active.get(draft)
    },
    save(draft: Intent, values: Iterable<Preparation>) {
      const reads = [...values]
      if (!reads.length) return
      if (active.size >= 128) active.delete(active.keys().next().value!)
      active.set(draft, reads)
      if (!timer) prune()
    },
    remove(draft?: Intent) {
      if (!draft) return
      const reads = active.get(draft)
      active.delete(draft)
      return reads
    },
    clear() {
      clearTimeout(timer)
      timer = undefined
      active.clear()
    },
  }
}

function snapshot(
  state: State,
  session: Session,
  job: Input,
): Pick<Preparation, 'current' | 'value'> | undefined {
  if (job.capabilityId === 'knowledge.query') {
    const notes = state.agents.find((a) => a.id === session.agentId)?.knowledge
    const note = notes && agentAnswer(String(job.input.text), notes)
    if (note)
      return {
        current: () => state.agents.find((a) => a.id === session.agentId)?.knowledge === notes,
        value: { kind: 'note', note },
      }
    return
  }
  const orders = () => (session.simulation?.sandbox ? (session.sandboxOrders ?? state.orders) : state.orders)
  const index = orders()?.findIndex((order) => order.id === job.input.orderId) ?? -1
  const order = orders()?.[index]
  if (!order) return
  const { id, status, address } = order
  return {
    current: () => {
      const live = orders()?.[index]
      return live?.id === id && live.status === status && live.address === address
    },
    value: { kind: 'order', result: orderAction([order], job), preview: { orderId: id, status } },
  }
}

export function prefetch(
  state: State,
  policy: Policy,
  session: Session,
  plans: Plan[],
  text: string,
  phase: 'partial' | 'final',
  previous?: TurnCallHistory,
  cache?: Preparation[],
) {
  const reads = new Map<Plan, Preparation>()
  const trace = closeHistory(previous, phase === 'final' && !cache ? 'stale' : 'discarded')
  // The previous trace may already have lost older rows to the bound. Every
  // live candidate is in the latest revision and therefore still retained.
  const draft = cache?.flatMap((read) => {
    const call = trace.calls[previous?.calls.indexOf(read.call) ?? -1]
    return call ? [{ ...read, call }] : []
  })
  if (policy.allowPredict && state.agents.some((a) => a.id === session.agentId && a.enabled)) {
    for (const plan of plans) {
      const capabilityId = localRead(state, policy, plan)
      if (!capabilityId || plan.intent.status !== 'matched') continue
      const started = performance.now()
      const job = { capabilityId, input: functionInput(plan, text) }
      const candidate =
        (phase === 'partial' || !!draft?.[0]?.call.replyCandidate) &&
        plans.length === 1 &&
        policy.approval !== 'all' &&
        canDraft(state, plan, capabilityId, text)
      const index = draft?.findIndex((read) => matchesFrame(read, job, candidate)) ?? -1
      const prior = index >= 0 ? currentRead(draft!.splice(index, 1)[0], job) : undefined
      if (prior) {
        if (phase === 'partial') {
          const call = record(trace, {
            capabilityId,
            phase,
            revision: plans[0].intent.revision,
            sourceRevision: prior.call.sourceRevision ?? prior.call.revision,
            ...(candidate && { replyCandidate: true }),
            outcome: 'prepared',
            durationMs: elapsed(started),
          })
          reads.set(plan, { ...prior, call })
        } else {
          prior.call.outcome = 'prepared'
          reads.set(plan, { ...prior, partial: true })
        }
        continue
      }
      const result = snapshot(state, session, job)
      const call = record(trace, {
        capabilityId,
        phase,
        revision: plans[0].intent.revision,
        ...(candidate && phase === 'partial' && result?.value.kind === 'order' && { replyCandidate: true }),
        outcome: result ? 'prepared' : 'miss',
        durationMs: elapsed(started),
      })
      if (result) reads.set(plan, { ...identity(job, call), ...result })
    }
  }
  return { reads, trace }
}
