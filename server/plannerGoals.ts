import {
  isPlannerTool,
  readKey,
  usesPlanner,
  type PlannedRead,
  type PlanningAgent,
  type PlannerReason,
} from '../planning.ts'
import type { Session, State, Agent } from '../shared.ts'
import type { Plan } from './intentPlan.ts'
import { assistedRead, dialogueAct, effectivePolicy, orderNumbers } from './intent.ts'
import { readableRule } from './readFeedback.ts'
import { detectInjection, redactPII } from './turnSafety.ts'

export function plannerFor(state: State, session: Session) {
  if (session.plannerTest)
    return state.planners?.find(
      (p) =>
        p.id === session.plannerTest!.id &&
        p.version === session.plannerTest!.version &&
        p.agentId === session.agentId,
    )
  const voice = ['voice', 'phone', 'avatar', 'sim'].includes(session.channel)
  if (!voice && session.channel !== 'chat') return
  return state.planners?.find((p) => p.agentId === session.agentId && usesPlanner(p.channel, voice))
}

type Scope = {
  state: State
  agent: Agent
  session: Session
  text: string
  profile: PlanningAgent
  plans: Plan[]
  restricted: boolean
}

export function readGoals({ state, agent, session, text, profile, plans, restricted }: Scope) {
  const ids = orderNumbers(redactPII(text))
  const parts: string[] = []
  const questions = new Map<string, string>()
  const goals: PlannedRead[] = []
  const proposals: PlannedRead[] = []
  const blocked = (reason: PlannerReason) => ({ reason, goals: [], proposals: [], ids, parts, questions })
  if (
    restricted ||
    !agent.enabled ||
    agent.topic?.enabled ||
    agent.flowId ||
    session.status !== 'active' ||
    session.demo ||
    (session.sandbox && !session.plannerTest) ||
    session.simulation?.sandbox ||
    session.brief ||
    session.fork ||
    (session.simulation && !['voice', 'phone', 'avatar'].includes(session.channel)) ||
    !plans.length ||
    plans.length > 6 ||
    ids.length > 6 ||
    text.length > 1200 ||
    session.intents.some((i) => i.status === 'missing' && !i.contextClosed) ||
    detectInjection(text) ||
    dialogueAct(text, state.interruption) !== 'normal' ||
    /不要|别查|不需要|无需|不想|不用|不查|禁止|取消|退[货款单]|改址|改.{0,4}地址|转接|(?:找|转)人工|(?:don['’]?t|do not|\bnever\b|refund|cancel|change address)/i.test(
      text,
    )
  )
    return blocked('guarded')
  const policy = effectivePolicy(state, agent.id)
  if (policy.approval === 'all' || (!session.plannerTest && agent.assistance?.readLimit === 0))
    return blocked('disabled')
  for (const p of plans) {
    const i = p.intent
    if (
      p.reused ||
      p.externalOrder ||
      p.reply ||
      p.handoff ||
      p.model ||
      p.waitMs ||
      p.inheritedCondition ||
      i.inquiryFor ||
      i.resumesId ||
      i.parentIntentId ||
      i.topic ||
      i.feeQuote ||
      i.feeFollowUp ||
      i.disambiguation ||
      i.risk !== 'low' ||
      i.interruptedId ||
      i.reviewSupport
    )
      return blocked('guarded')
    if (i.status === 'unknown' && !p.calls.length && plans.length === 1) {
      // On an unresolved *question*, optional candidates are grounded in
      // the current utterance. Neither history nor the model can supply IDs.
      if (ids.length > 1) return blocked('uncertain')
      if (ids.length === 1 && /包裹|配送|运输|寄到|派送|寄出|快递|物流|shipping|shipment|parcel/i.test(text))
        proposals.push({ tool: 'logistics.query', subject: 1 })
      if (ids.length === 1 && /状态|发货|订单|单子|下单|货品|order|status/i.test(text))
        proposals.push({ tool: 'order.query', subject: 1 })
      if (!ids.length && /吗|多久|何时|哪|如何|怎么|能否|为什么|[?？]|^how |^what |^when /i.test(text))
        proposals.push({ tool: 'knowledge.query', subject: 0 })
      if (!proposals.length || (!session.plannerTest && !profile.modelId)) return blocked('uncertain')
      continue
    }
    if (
      !isPlannerTool(i.type) ||
      i.status !== 'matched' ||
      p.calls.length !== 1 ||
      p.calls[0].approval ||
      p.calls[0].id !== i.type ||
      i.capabilityId !== i.type
    )
      return blocked(i.status === 'missing' ? 'uncertain' : 'guarded')
    let read: PlannedRead
    if (i.type === 'knowledge.query') {
      const clause = p.inputText?.trim() || text
      // Remove only a leading request verb. Keep every qualifier, negation
      // and product code, and never build a new query from model text.
      const stripped = clause.replace(
        /^(?:然后|再|另外)?(?:请|帮我)?(?:查一下|查下|查询|查|问一下|问下|问)\s*/u,
        '',
      )
      const query = stripped.length >= 2 ? stripped : clause
      if (!text.includes(query)) return blocked('guarded')
      if (!parts.includes(query)) parts.push(query)
      read = { tool: i.type, subject: 0, part: parts.indexOf(query) + 1 }
    } else {
      const orderId = i.entities.orderId
      if (!orderId || !ids.includes(orderId)) return blocked('uncertain')
      read = { tool: i.type, subject: ids.indexOf(orderId) + 1 }
    }
    if (!goals.some((g) => readKey(g) === readKey(read))) goals.push(read)
    questions.set(
      readKey(read),
      read.part ? parts[read.part - 1] : p.inputText && text.includes(p.inputText) ? p.inputText : text,
    )
  }
  if (
    [...goals, ...proposals].some(
      (r) => !profile.tools.includes(r.tool) || !readableRule(state, agent, r.tool, policy),
    )
  )
    return blocked('disabled')
  return { goals, proposals, ids, parts, questions, reason: undefined }
}

export function authorizeRead(
  state: State,
  agent: Agent,
  profile: PlanningAgent,
  read: PlannedRead,
  text: string,
  { ids, parts }: ReturnType<typeof readGoals>,
) {
  if (!profile.tools.includes(read.tool)) return
  const orderId = read.subject ? ids[read.subject - 1] : undefined
  if (read.tool !== 'knowledge.query' && !orderId) return
  const query = read.part ? parts[read.part - 1] : text
  if (!query || !text.includes(query)) return
  const plan = assistedRead(state, agent, query, read.tool, orderId)
  if (!plan || plan.externalOrder || plan.model || plan.handoff || plan.reply || plan.waitMs) return
  if (query !== text) plan.inputText = query
  return plan
}
