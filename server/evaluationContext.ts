import { invalidHistoricalQuote } from './feeQuote.ts'
import { feeContext } from './feeFollowUp.ts'
import { replayTextReader } from './replayText.ts'
import { isWrite } from '../capabilityRules.ts'
import { inactivePlan as idle } from './intentPlan.ts'
import type { BadCase } from '../badcases.ts'
import { readTurnHistory, type HistoryInput } from './turnHistory.ts'
import type { Evaluation, Intent, Message, Session, State } from '../shared.ts'
import { interruptionFor } from '../speech.ts'
import { indexRoute, planResolvedInquiry, planTurn, type Plan } from './intent.ts'
import type { KnowledgeSearch } from './knowledgeQuery.ts'
import { digest } from './phrases.ts'
import { topicTaskAllowed } from './topic.ts'
import {
  classifyInput,
  closeContext,
  contextChange,
  guardClarification,
  recordIntent,
} from './turnPlanning.ts'
import {
  recordContinuation,
  resumeAssistant,
  resolveResume,
  reusePendingWrite,
  turnContext,
  unavailableContinuation,
} from './turnResume.ts'

type Sample = Evaluation | BadCase
type History = {
  sessionId: string
  messageId: string
  channel: Session['channel']
  direction?: 'inbound' | 'outbound'
  prefix: HistoryInput[]
  invalidQuote?: ReadonlySet<string>
  anchor: HistoryInput
}
const unavailable = '原始轮次已失效或尚未完成，无法复测'
const tooLong = '前文过长，无法完整复测。请选择更早的轮次。'

// Rewritten regression examples (including a different agent) remain
// standalone inputs. Only an exact source match can inherit earlier slots.
function history(
  session: Session,
  messageId: string,
  sample: Sample,
  read: typeof readTurnHistory,
): History | string | undefined {
  const source = read(session, messageId)
  if (!source) return unavailable
  const { anchor } = source
  if (session.agentId !== sample.agentId || anchor.text !== sample.text.trim()) {
    if ('observed' in sample && anchor.text) return unavailable
    return
  }
  if (!anchor.text) return
  if (source.error === 'human') return '原始轮次由人工接待，无法复测智能体意图'
  if (source.error === 'control') return '原始轮次为通话指令或简短回应，无法复测业务意图'
  if (source.error === 'tooLong') return tooLong
  return {
    sessionId: session.id,
    messageId,
    channel: session.channel,
    direction: session.phone?.direction,
    prefix: source.prefix,
    anchor,
  }
}

// A synchronous policy comparison may plan and look up local knowledge only.
// Project which slots and approvals remain open under *this* policy without
// ever constructing a runtime, a model request, a timer or a task receipt.
function replay(
  state: State,
  agentId: string,
  source: History,
  readText: ReturnType<typeof replayTextReader>,
  search?: KnowledgeSearch,
): Plan[] {
  const agent = state.agents.find((a) => a.id === agentId)
  if (!agent?.enabled) return idle('智能体未启用')
  const session: Session = {
    id: source.sessionId,
    agentId,
    name: '',
    channel: source.channel,
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
    messages: [],
    intents: [],
    ...(source.direction && { phone: { direction: source.direction, phase: 'connected' } }),
  }
  // One synchronous replay can traverse the same DSL many times. The
  // lookup callback below is the only point where external code runs.
  // Do not carry the index into another row, policy or event-loop slice.
  let graph: ReturnType<typeof indexRoute> | undefined
  const route: typeof indexRoute = (flow) => (graph?.flow === flow ? graph : (graph = indexRoute(flow)))
  let speech = interruptionFor(state.interruption, session.phone)
  let parse = readText.parseFor(speech)
  // Planning, focus and continuation share journal entries by reference.
  // Keep the selected capability on that same local identity. Only the
  // pending/withdrawn interfaces below look up an external intent ID.
  const tools = new Map<Intent, string>()
  let pending: Map<string, string[]> | undefined
  // Closing a pending chain must not erase the identity of the write
  // for a later clarification. Never reuse a cancelled step as pending.
  let withdrawn: Map<string, string[]> | undefined
  // Offline replay does not replay human approvals. Every built-in order
  // mutation requires approval, including those behind a lookup.
  const writeStatus = (_: Session, intent: Intent, operation: string) =>
    pending?.get(intent.id)?.includes(operation)
      ? 'waiting_approval'
      : withdrawn?.get(intent.id)?.includes(operation)
        ? 'cancelled'
        : undefined
  // Reuse plain adjacent classifications and recurring fee questions in
  // this synchronous row. Never reuse a plan, entity or approval.
  // Exclude attachments, corrections and alias-specific targets.
  let recent: ReturnType<typeof classifyInput> | undefined
  // A search can edit speech settings or aliases in place. Drop both
  // row-local maps before giving the callback control.
  let questions: Map<string, ReturnType<typeof classifyInput>> | undefined
  let fees: Map<string, ReturnType<typeof feeContext>> | undefined
  const readFee = (text: string, rules: State['rules']) => {
    if (text.length > 512) return feeContext(text, rules)
    fees ??= new Map()
    if (!fees.has(text)) fees.set(text, feeContext(text, rules))
    const cached = fees.get(text)
    return cached && { ...cached }
  }
  readFee.change = readText.feeChange
  const lookup: KnowledgeSearch | undefined =
    search &&
    ((...args) => {
      recent = undefined
      questions = undefined
      fees = undefined
      graph = undefined
      const result = search(...args)
      speech = interruptionFor(state.interruption, session.phone)
      parse = readText.parseFor(speech)
      return result
    })
  const pendingCapabilities = (_: Session, id: string) => pending?.get(id)
  const canResume = (intent: Intent) =>
    tools.has(intent) && topicTaskAllowed(state, agent, intent, tools.get(intent)!)
  const turn = ({ text, interrupted, attached, aiResumed }: HistoryInput, prior: boolean): Plan[] => {
    if (aiResumed) resumeAssistant(session)
    if (session.status !== 'active') return idle('前文已转人工，无法继续复测')
    const last = recent?.text === text ? recent : questions?.get(text)
    const input =
      !attached && last?.rules === state.rules
        ? last
        : classifyInput(agent, text, speech, attached, state.rules, readText(text), readFee, parse)
    recent = !attached && !input.parts && !input.aliases ? input : undefined
    if (prior && recent && input !== last && input.facts?.consultation === 'fee')
      (questions ??= new Map()).set(text, input)
    const { act, switching, control } = input
    if (control) return idle('本轮未发起新操作', 'unknown')
    const context = turnContext(session)
    const message: Message = {
      id: String(session.messages.length + 1),
      role: 'user',
      text,
      createdAt: 0,
      caseInfo: interrupted ? { interrupted: true } : {},
    }
    // Preserve the same presence-only boundary as the branch runtime.
    if (attached) message.attachments = [{ name: '', mime: '', url: '' }]
    if (session.awaitingAiTurn) {
      message.caseInfo!.aiResumed = true
      delete session.awaitingAiTurn
    }
    const change = contextChange(
      session,
      context,
      agent,
      text,
      input,
      speech,
      pendingCapabilities,
      message.caseInfo!,
      writeStatus,
    )
    session.messages.push(message)
    if (change?.clarification !== undefined) return idle(change.clarification, 'unknown')
    let plans: Plan[] | undefined
    if (change && 'inquiry' in change) {
      plans = planResolvedInquiry(state, context.planning, text, change.inquiry, route)
    } else if (change) {
      if ('readAfterDecision' in change && change.readAfterDecision)
        plans = planResolvedInquiry(state, context.planning, text, change.readAfterDecision, route)
      if (change.replacement)
        plans = planTurn(state, agentId, text, change.replacement, lookup, undefined, input, route)
      for (const i of session.intents) {
        if (i.status !== 'waiting_approval' || (change.target && !change.target.has(i.id))) continue
        i.status = 'cancelled'
        // Like the live scheduler, remove the withdrawn steps immediately.
        // A later unqualified refusal must find the nearest still-open order.
        const cancelled = pending?.get(i.id)
        if (cancelled) (withdrawn ??= new Map()).set(i.id, cancelled)
        pending?.delete(i.id)
        tools.delete(i)
      }
      closeContext(session, change)
      if (!switching && (!plans || plans.every((p) => p.intent.type === 'unknown' && !p.intent.topic)))
        return idle('本轮撤回或停止，不发起新操作', 'unknown')
    }
    if (!plans?.length)
      plans = planTurn(
        state,
        agentId,
        text,
        context.planning,
        lookup,
        attached ? undefined : context.previous?.caseInfo?.continuationChoice,
        input,
        route,
      )
    guardClarification(
      session,
      context,
      plans,
      message.caseInfo!,
      text,
      writeStatus,
      state.rules,
      undefined,
      undefined,
      prior ? undefined : source.invalidQuote,
    )
    if (!attached && act === 'normal' && !change) {
      const resume = resolveResume(session, context, text, plans, writeStatus, input.facts)
      if (resume.kind === 'closed') return idle(unavailableContinuation, 'unknown')
      if (resume.kind === 'split') return idle('请分开说明要继续的业务和其他问题', 'unknown')
      if (resume.kind === 'clarify') {
        message.caseInfo!.continuationChoice = resume.choice
        return idle('请指定要继续的订单号', 'unknown')
      }
      if (resume.kind === 'reuse' && resume.intents.every((i) => tools.has(i) || i.status === 'missing')) {
        if (!resume.intents.every((i) => topicTaskAllowed(state, agent, i, tools.get(i) ?? '')))
          return idle('主题已变更，无法继续')
        recordContinuation(message.caseInfo!, resume)
        return resume.intents.map((intent) => ({
          intent,
          calls: [],
          waitMs: 0,
          steps: ['续接 · ' + intent.type],
          reply: '续接原轮',
        }))
      }
      if (resume.kind === 'reuse' && resume.intents.some((i) => isWrite(i.type)))
        return idle(unavailableContinuation, 'unknown')
    }
    reusePendingWrite(session, plans, message.caseInfo!, canResume, writeStatus)
    if (prior)
      for (const plan of plans) {
        if (plan.reused) continue
        const { intent, calls, handoff } = plan
        recordIntent(session, intent, message.id)
        if (intent.status !== 'matched') continue
        const approval = calls.find((c) => c.approval)
        intent.status = approval ? 'waiting_approval' : 'completed'
        if (approval)
          (pending ??= new Map()).set(
            intent.id,
            calls
              .slice(calls.indexOf(approval))
              .map((c) => (c.id === plan.externalOrder?.id ? plan.externalOrder.operation : c.id)),
          )
        if (calls.length) tools.set(intent, (approval ?? calls.at(-1)!).id)
        if (!approval && (handoff !== undefined || calls.some((c) => c.id === 'human.transfer')))
          session.status = 'human'
      }
    return plans
  }
  for (const input of source.prefix) {
    if (session.status !== 'active' && !input.aiResumed) return idle('前文已转人工，无法继续复测')
    turn(input, true)
    if (input.feeClosed && session.intents.length) delete session.intents.at(-1)!.feeContext
  }
  return turn(source.anchor, false)
}

// The index lives only for the current evaluation batch. Legacy
// turn origins had no session ID and are usable only when globally unique.
export function prepareEvaluations(state: State, search?: KnowledgeSearch, read = readTurnHistory) {
  const readText = replayTextReader(true)
  let sessions: Map<string, Session> | undefined
  let legacy: Map<string, Session | undefined> | undefined
  let cases: Map<string, BadCase> | undefined
  function resolve(sample: Sample) {
    let ref: { sessionId?: string; messageId?: string } | undefined
    if ('observed' in sample) ref = sample
    else if (sample.origin?.kind === 'turn') ref = sample.origin
    else if (!sample.origin && sample.id.startsWith('bc-')) {
      cases ??= new Map(state.badCases?.map((item) => ['bc-' + item.id, item]))
      const item = cases.get(sample.id)
      // Legacy promotions lack an origin. A changed label must never change
      // which historical inputs the candidate receives.
      if (item && item.agentId === sample.agentId && item.text === sample.text) ref = item
    }
    if (!ref?.messageId) return 'origin' in sample && sample.origin?.kind === 'turn' ? unavailable : undefined
    let session: Session | undefined
    if (ref.sessionId !== undefined) {
      sessions ??= new Map(state.sessions.map((s) => [s.id, s]))
      session = sessions.get(ref.sessionId)
    } else if ('origin' in sample && sample.origin?.kind === 'turn') {
      if (!legacy) {
        legacy = new Map()
        for (const s of state.sessions)
          for (const m of s.messages) legacy.set(m.id, legacy.has(m.id) ? undefined : s)
      }
      session = legacy.get(ref.messageId)
    }
    if (!session) return unavailable
    const result = history(session, ref.messageId, sample, read)
    if (typeof result === 'object')
      result.invalidQuote = invalidHistoricalQuote(state, session, ref.messageId, result.anchor.text, search)
    return result
  }
  return (sample: Sample) => {
    const source = resolve(sample)
    return {
      sessionId: typeof source === 'object' ? source.sessionId : undefined,
      messageId: typeof source === 'object' ? source.messageId : undefined,
      contextCount: typeof source === 'object' ? source.prefix.length : undefined,
      contextError: typeof source === 'string' ? source : undefined,
      get version() {
        return source && digest(source)
      },
      plan(ctx = state) {
        if (!source) return planTurn(ctx, sample.agentId, sample.text, undefined, search)
        if (typeof source === 'string') return idle(source)
        return replay(ctx, sample.agentId, source, readText, search)
      },
    }
  }
}

export function createEvaluationPlanner(state: State, search?: KnowledgeSearch) {
  const prepare = prepareEvaluations(state, search)
  return (sample: Sample) => prepare(sample).plan()
}

export function planEvaluation(state: State, sample: Sample, search?: KnowledgeSearch) {
  return createEvaluationPlanner(state, search)(sample)
}
