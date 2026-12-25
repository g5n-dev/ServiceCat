import { reviewedRead, readableRule, readConfidence } from './readFeedback.ts'
import { inScope, openingRead, tighten } from './brief.ts'
import { isWrite, needsApproval } from '../capabilityRules.ts'
import { alternatives, ambiguousAddress, clarify, distinguish } from './intentAmbiguity.ts'
import { missingSlot } from './intentSlots.ts'
import { arrange, committedIntent, openRequests } from './intentOrder.ts'
import { englishDenial, keywordScore, matchesTerm } from '../intentTerms.ts'
import { scopedTurn, switchesTopic } from './topic.ts'
import { randomUUID } from 'node:crypto'
import { resolveCapability, ToolError } from './connections.ts'
import {
  isPolicyQuestion,
  knowledgeTopic,
  rejectedTopic,
  resolveAnswer,
  unconfirmedAnswer,
  type KnowledgeSearch,
} from './knowledgeQuery.ts'
import { classifySpeech, defaultInterruption, type Interruption } from '../speech.ts'
import type { Agent, FlowNode, Intent, Policy, Session, State } from '../shared.ts'
import type { Plan } from './intentPlan.ts'
export type { Plan, Step } from './intentPlan.ts'
export { isWrite }

// Partial input is deliberately parsed without model calls. A partial or an
// acknowledgement may NEVER create a task or approve an earlier proposal.
const NEGATIVE =
  /(?:不再|不要|不用|无需|别|不想|不需要|不打算|禁止|不)(?:再|帮我|给我|继续|去|执行|申请|办理|做|进行)*(?:取消|查询|修改|退款|退货|下单|退单|查|改|发货|转接|处理|换货)|(?:取消|退货|退款|下单|改地址)(?:不用|不要|算了)/i
const CORRECTION =
  /(?:不对|说错|打错|不是(?:这个|那个|这笔|那笔|订单|它|要|[A-Z0-9])|更正|换(?:一|另)?(?:个|笔)订单|重来|改查|我指的是|我的意思是|应该是|actually|i meant)/i

// Avoid treating the abbreviation in "order no. SC123" as either a
// refusal or a sentence boundary. Keep "no" intact outside an actual ID.
const expandOrderNo = (text: string) =>
  text.replace(/\border\s+no\b\.?(?=\s*[:#]?\s*[a-z0-9_-]{0,36}\d)/gi, 'order number')
const clausesOf = (text: string) =>
  expandOrderNo(text).split(/(?:而是|其实是|应该是|我指的是|我说的是|我的意思是|[,，。；;]|\bbut\b|\.\s+)/i)

// Ask the runtime keyword matcher whether the verb is actually refused.
// This keeps contractions, auxiliary words and word boundaries consistent.
// A request not to change a password is unrelated to a shipping address.
function refusedOrderType(clause: string) {
  if (!englishDenial.test(clause)) return
  const lower = clause.toLowerCase()
  if (/\brefund\b/.test(lower) && !matchesTerm(lower, 'refund')) return 'order.refund'
  if (
    /\bcancel\b(?:\s+(?:my|the|this|that|an))?(?=\s*(?:order\b|it\b|#|[a-z]{0,8}[-_]?\d|$|[!?.]))/.test(
      lower,
    ) &&
    !matchesTerm(lower, 'cancel')
  )
    return 'order.cancel'
  const change = lower.match(
    /\b(change|modify|update)\b(?:\s+(?:my|the|this|that|shipping|delivery|billing)){0,3}\s+address\b/,
  )
  if (change && !matchesTerm(lower, change[1])) return 'order.address'
}

// An empty set means an explicit refusal with no matching request. Never
// fall back to revoking the newest unrelated turn. Without an order number,
// limit withdrawals to the latest matching order, including suspended slots.
export function refusedIntents(text: string, session: Session) {
  if (!englishDenial.test(text)) return
  // A bare "no" can decline a current clarification, not an approval from
  // a different turn. Ignore an ASR draft when identifying that question.
  if (/^no(?:[, ]+thank(?:s| you))?[.!?]?$/i.test(text.trim())) {
    const current = session.intents.findLast(committedIntent)
    if (
      current?.status === 'missing' &&
      !current.entities.orderId &&
      ['order.refund', 'order.cancel', 'order.address'].includes(current.type)
    )
      return new Set([current.id])
    return
  }
  const refusals = new Map<string, Set<string>>()
  for (const part of clausesOf(text)) {
    const type = refusedOrderType(part)
    if (!type) continue
    const targets = refusals.get(type) ?? new Set<string>()
    for (const order of orderNumbers(part)) targets.add(order)
    refusals.set(type, targets)
  }
  if (!refusals.size) return
  const ids = new Set<string>()
  for (let n = session.intents.length - 1; n >= 0; n--) {
    const i = session.intents[n]
    const targets = refusals.get(i.type) ?? refusals.get(i.capabilityId ?? '')
    if (!targets || !['missing', 'waiting_approval', 'executing'].includes(i.status)) continue
    const order = i.entities.orderId
    if (order) {
      if (targets.size && !targets.has(order)) continue
      targets.add(order)
    }
    ids.add(i.id)
  }
  return ids
}

export function dialogueAct(raw: string, config: Interruption = defaultInterruption) {
  const text = raw.trim()
  const act = classifySpeech(text, config)
  if (act !== 'normal') return act
  if (
    CORRECTION.test(text) ||
    NEGATIVE.test(text) ||
    (englishDenial.test(text) && clausesOf(text).some(refusedOrderType))
  )
    return 'correct'
  return 'normal'
}

export function revisedText(text: string, config: Interruption = defaultInterruption) {
  if (dialogueAct(text, config) !== 'correct') return text.trim()
  // Drop only the rejected clause. Preserve the requested replacement.
  return clausesOf(text)
    .filter((part) => !NEGATIVE.test(part) && !refusedOrderType(part) && !/不是|不对|说错|打错/.test(part))
    .join('，')
    .trim()
}

export function orderNumbers(text: string): string[] {
  const result = new Set<string>()
  const normalized = text.normalize('NFKC')
  for (const m of normalized.matchAll(
    /(?:订单(?:编?号|号)?|单号|订单编号|order(?:\s*(?:number|no\.?))?|#)\s*(?:[为是:#：]|叫)?\s*([a-z0-9][a-z0-9_-]{2,36})|(?<![a-z0-9])([a-z]{1,8}[-_]?\d{3,24})(?![a-z0-9])/gi,
  )) {
    const id = (m[1] || m[2]).toUpperCase()
    if (/\d/.test(id)) result.add(id)
  }
  // In “订单 12345 或 67890” the second number has no repeated prefix.
  // Carry the marker only over an explicit list, never over an address.
  if (result.size) {
    for (const item of normalized.matchAll(
      /([a-z0-9_-]{3,37})\s*(?:还是|或者|或是|或|和|、|\bor\b)\s*(\d{3,24})(?![a-z0-9_号栋室])/gi,
    )) {
      if (result.has(item[1].toUpperCase())) result.add(item[2])
    }
  }
  // A direct answer to a clarification can consist of the number alone.
  if (/^\s*\d{3,24}\s*[。.！!]?\s*$/.test(normalized)) result.add(normalized.match(/\d+/)![0])
  return [...result]
}

export function extractAddress(text: string): string | undefined {
  const match = text.match(
    /(?:地址(?:改|换|修改|是|为|[:：])|(?:改|换|寄|送)(?:成|到|为))\s*(?:成|为|是|到|[:：])?\s*([^，,。!！?？;；]{4,150})/u,
  )
  return match?.[1]?.trim()
}

export function isConditionalCancel(text: string) {
  return /未发货|没(?:有)?(?:寄出|发货|发出)|还(?:未|没)发|没出库|not shipped|unshipped/i.test(text)
}

export function effectivePolicy(state: State, agentId: string, brief?: Session['brief']): Policy {
  return tighten(agentPolicy(state, agentId), brief)
}
function agentPolicy(state: State, agentId: string): Policy {
  const policy = state.policy
  if (!policy.agentId || policy.agentId === agentId) return policy
  return {
    approval: 'write',
    allowInterrupt: true,
    allowPredict: true,
    minConfidence: 0.65,
    timeoutMs: 10000,
    maxConcurrent: 4,
    retries: 0,
  }
}

const weights = { low: 0, medium: 1, high: 2 }
const demoOrder = 'SC20260518'

// Existing sessions and queued jobs can predate the provenance flag. Only
// trust this particular fixture ID when the customer actually supplied it.
export function unconfirmedDemoOrder(intent: Intent, id: unknown = intent.entities.orderId) {
  return id === demoOrder && intent.orderIdConfirmed !== true
}

function hypotheses(state: State, raw: string, previous?: Intent) {
  const text = revisedText(raw, state.interruption)
  const lower = text.toLowerCase()
  const orders = orderNumbers(text)
  const correcting = dialogueAct(raw, state.interruption) === 'correct'
  const yesterday = /昨天|昨日|yesterday/i.test(text)
  const prior = previous && !['cancelled', 'provisional'].includes(previous.status) ? previous : undefined
  const isAddressReply =
    prior?.status === 'missing' &&
    (prior.type === 'order.address' || prior.missingSlot === 'address') &&
    !orders.length &&
    text.length >= 4 &&
    /省|区|市|路|街|道|县|巷|栋|号楼/.test(text)
  const address = extractAddress(text) ?? (isAddressReply ? text : undefined)
  const entities: Record<string, string> = {}
  if (yesterday) entities.order_time = 'yesterday'
  if (orders.length === 1) entities.orderId = orders[0]
  else if (yesterday && !orders.length) entities.orderId = demoOrder
  else if (
    !correcting &&
    !orders.length &&
    prior?.entities.orderId &&
    !prior.briefOrder &&
    !/另外|其他|另.*单|今天|前天|上周|换一/.test(text)
  ) {
    entities.orderId = prior.entities.orderId
  }
  if (address) entities.address = address
  if (isConditionalCancel(text)) entities.shipping_status = 'not_shipped'
  const hits = state.rules
    .filter((rule) => rule.enabled)
    .flatMap((rule) => {
      const score = keywordScore(lower, rule.keywords)
      return score ? [{ rule, score }] : []
    })
    .sort((a, b) => b.rule.priority - a.rule.priority || b.score - a.score)
  const { hits: matches, collision } = distinguish(hits, lower)
  const previousRule = prior && state.rules.find((r) => r.enabled && r.type === prior.type)
  if (
    previousRule &&
    (orders.length || address || yesterday) &&
    !englishDenial.test(expandOrderNo(raw)) &&
    (prior?.status === 'missing' ||
      (correcting && orders.length && !matches.length && prior?.status !== 'completed')) &&
    matches.every((m) => m.rule.type === 'order.query')
  ) {
    if (prior.entities.shipping_status) entities.shipping_status = prior.entities.shipping_status
    if (!entities.address && !correcting && prior.entities.address) entities.address = prior.entities.address
    matches.unshift({ rule: previousRule, score: 3 })
  }
  if (
    !matches.length &&
    orders.length &&
    (/查|看|进度|状态|track|status/i.test(text) || text.trim().toUpperCase() === orders[0])
  ) {
    const query = state.rules.find((r) => r.enabled && r.type === 'order.query')
    if (query) matches.push({ rule: query, score: 2 })
  }
  const explicitQuery =
    /查|看|物流|进度|状态|到哪|哪里|什么时候|发货了吗|发了[吗没]|快递|track|status|where/i.test(text)
  const hasSpecific = matches.some((m) => m.rule.type !== 'order.query')
  const seen = new Set<string>()
  const results: Intent[] = []
  for (const { rule, score } of matches) {
    const ambiguous = collision?.has(rule.type)
    if (seen.has(rule.type) || (!ambiguous && rule.type === 'order.query' && hasSpecific && !explicitQuery))
      continue
    if (
      !ambiguous &&
      rule.type === 'order.query' &&
      matches.some((m) => m.rule.type === 'logistics.query') &&
      !/(?:查|看)(?:询|一下|看)?(?:我的|昨天的?)?订单.*(?:再|和|还|以及|顺便|同时|[,，；;]).*(?:物流|快递|包裹)/.test(
        text,
      )
    )
      continue
    seen.add(rule.type)
    const risk = isWrite(rule.type) && rule.risk === 'low' ? 'medium' : rule.risk
    const current: Intent = {
      id: randomUUID(),
      type: rule.type,
      revision: 1,
      status: 'recognized',
      createdAt: Date.now(),
      entities: { ...entities },
      risk,
      capabilityId: rule.capabilityId,
      ruleId: rule.id,
      confidence: Math.min(99, (score >= 3 ? 91 : score === 2 ? 86 : 72) + (entities.orderId ? 6 : 0)) / 100,
    }
    if (!orders.length && !yesterday && entities.orderId === demoOrder && prior?.orderIdConfirmed === true)
      current.orderIdConfirmed = true
    if (orders.length > 1) {
      current.status = 'missing'
      current.reason = '检测到多个订单号，请每次指定一个订单号。'
    }
    results.push(current)
  }
  if (collision?.size) clarify(results, 'collision', '同一说法对应多项业务，请具体说明想办理哪一项。')
  if (!results.length)
    results.push({
      id: randomUUID(),
      type: 'unknown',
      confidence: 0,
      revision: 1,
      status: 'unknown',
      risk: 'low',
      entities,
      createdAt: Date.now(),
      reason: '没有匹配的意图规则',
    })
  return results
}

function condition(node: FlowNode, intent: Intent, text: string) {
  const value = node.value.trim()
  if (value.includes('=')) {
    const [name, ...rest] = value.split('=')
    const key = name.trim()
    const candidate = key === 'risk' ? intent.risk : key === 'intent' ? intent.type : intent.entities[key]
    return candidate === rest.join('=').trim()
  }
  return value === intent.type || (!!value && text.includes(value))
}

function compile(
  state: State,
  agent: Agent | undefined,
  intent: Intent,
  text: string,
  brief?: Session['brief'],
): Plan {
  const plan: Plan = { intent, steps: ['识别 · ' + intent.type], calls: [], waitMs: 0 }
  function blocked(reason: string, status = 'blocked') {
    plan.calls = []
    plan.waitMs = 0
    plan.reply = plan.model = plan.handoff = undefined
    plan.steps.push(reason)
    intent.status = status
    intent.reason = reason
    return plan
  }
  if (!agent?.enabled) return blocked('智能体未启用')
  const limited = !inScope(brief, intent)
  if (limited && intent.type !== 'human.transfer') return blocked('该意图不在本次会话的受理范围内')
  if (intent.status === 'missing') return blocked(intent.reason!, 'missing')
  const policy = effectivePolicy(state, agent.id, brief)
  if (intent.status !== 'unknown' && intent.confidence < policy.minConfidence)
    return blocked('意图得分未达到策略阈值')
  const flow = agent.flowId && state.flows.find((x) => x.id === agent.flowId && x.enabled)
  if (agent.flowId && !flow) return blocked('智能体绑定的流程未启用')
  let approval = policy.approval === 'all' || intent.risk !== 'low' || isWrite(intent.type)
  if (flow) {
    const triggers = flow.nodes.filter((n) => n.type === 'trigger')
    let node: FlowNode | undefined =
      triggers.find((n) => n.value === intent.type) ?? triggers.find((n) => n.value === '*' || !n.value)
    if (!node) return blocked('流程未配置该意图的触发器')
    const seen = new Set<string>()
    while (node) {
      if (seen.has(node.id)) return blocked('流程中存在循环')
      seen.add(node.id)
      ;(plan.nodeIds ??= []).push(node.id)
      const current: FlowNode = node
      const value = current.value.trim()
      plan.steps.push(current.label || current.type)
      let next = flow.edges.filter((e) => e.source === current.id)
      switch (current.type) {
        case 'condition': {
          const branch = condition(current, intent, text) ? 'yes' : 'no'
          next = next.filter((e) => e.branch === branch)
          if (!next.length) return blocked('条件分支未连接 · ' + branch)
          break
        }
        case 'approval':
          approval = true
          break
        case 'wait':
          if (!Number.isInteger(Number(value)) || Number(value) < 0 || Number(value) > 30000)
            return blocked('等待时长无效')
          plan.waitMs += Number(value)
          break
        case 'capability':
          plan.calls.push({ id: value || intent.capabilityId || '', approval, waitMs: plan.waitMs })
          plan.waitMs = 0
          break
        case 'reply':
          plan.reply = value
          break
        case 'model':
          plan.model = value
          break
        case 'handoff':
          plan.handoff = value
          break
      }
      if (next.length > 1) return blocked('存在多条出边，执行顺序不明确')
      if (!next.length) break
      node = flow.nodes.find((n) => n.id === next[0].target)
      if (!node) return blocked('找不到下一个流程节点')
    }
    if (!plan.calls.length && !plan.reply && plan.model === undefined && plan.handoff === undefined)
      return blocked('流程没有可执行节点')
  } else if (intent.capabilityId) {
    plan.calls.push({ id: intent.capabilityId, approval, waitMs: 0 })
  } else if (intent.status === 'unknown') return blocked('没有匹配的意图规则', 'unknown')
  else return blocked('意图未映射能力')
  if (
    limited &&
    (plan.model !== undefined ||
      (!plan.calls.length && plan.handoff === undefined) ||
      plan.calls.some((step) => !inScope(brief, intent, step.id)))
  )
    return blocked('该意图不在本次会话的受理范围内')
  for (const step of plan.calls) {
    if (!step.id) return blocked('意图未映射能力')
    if (intent.confidence < policy.minConfidence) return blocked('意图得分未达到策略阈值')
    const cap = state.capabilities.find((c) => c.id === step.id)
    if (!cap?.enabled || !agent.capabilityIds.includes(step.id))
      return blocked('能力未启用或未授权 · ' + step.id)
    if (cap.connectionId !== undefined) {
      try {
        // Previews and policy reports must reject the same disabled or
        // missing binding as dispatch, without decrypting its credentials.
        resolveCapability(state, cap)
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
        return blocked(error.message)
      }
    }
    if (weights[cap.risk] > weights[intent.risk]) intent.risk = cap.risk
    const missing = missingSlot(cap, intent)
    if (missing) {
      intent.missingSlot = missing
      return blocked(
        missing === 'orderId' ? '请提供订单号，例如 SC20260518。' : '请提供新的收货地址。',
        'missing',
      )
    }
    step.approval ||= needsApproval(cap)
    plan.steps.push(cap.name + (step.approval ? ' · 需审批' : ' · 允许执行'))
  }
  if (plan.calls.length) intent.capabilityId = plan.calls[0].id
  intent.status = 'matched'
  delete intent.reason
  return plan
}

// A flow can answer directly, without executing knowledge.query. Apply
// the same pause rule to that fallback, after permissions and topic filtering.
export function checkDirectAnswer(
  plan: Plan,
  text: string,
  search?: KnowledgeSearch,
  known?: ReturnType<typeof resolveAnswer>,
) {
  const { intent } = plan
  if (
    !search ||
    plan.calls.length ||
    plan.handoff !== undefined ||
    (intent.type !== 'unknown' && intent.type !== 'knowledge.query') ||
    (intent.status !== 'unknown' && intent.status !== 'matched') ||
    intent.topic?.action === 'boundary' ||
    intent.topic?.action === 'redirect'
  )
    return
  const answer = known ?? resolveAnswer(search, plan.inputText || text)
  if (!answer.needsReview) return
  plan.model = undefined
  plan.reply = unconfirmedAnswer
  plan.waitMs = 0
  intent.reason = answer.evidenceReview
    ? '知识证据有冲突或未覆盖全部问题，需人工核实'
    : answer.semanticReview
      ? '语义知识候选存在歧义，需人工核实'
      : '相关知识均已暂停，需人工核实'
  plan.steps.push(intent.reason)
}

// An unrecognised utterance may only enter a registered local read.
// All normal policy, slot and permission checks still run in compile().
export function assistedRead(
  state: State,
  agent: Agent,
  text: string,
  type: string,
  orderId?: string,
  support?: number,
) {
  const rule = readableRule(state, agent, type, effectivePolicy(state, agent.id))
  if (!rule) return
  // A model's self-reported confidence cannot override a tightened workspace policy.
  const result = compile(
    state,
    agent,
    {
      id: randomUUID(),
      createdAt: Date.now(),
      status: 'recognized',
      revision: 1,
      type,
      capabilityId: type,
      ruleId: rule.id,
      risk: 'low',
      confidence: readConfidence,
      entities: orderId ? { orderId } : {},
      ...(orderId && { orderIdConfirmed: true }),
      ...(support ? { reviewSupport: support } : { modelSelected: true }),
    },
    text,
  )
  if (
    result.intent.status === 'matched' &&
    result.calls.length === 1 &&
    !result.calls[0].approval &&
    result.calls[0].id === type
  )
    return result
}

export function planTurn(
  state: State,
  agentId: string,
  text: string,
  session?: Session,
  search?: KnowledgeSearch,
): Plan[] {
  const agent = state.agents.find((a) => a.id === agentId)
  // The topic planner can rewrite the input. Opening context is never
  // eligible across an explicit change, even on a session's first utterance.
  const opening =
    agent?.topic?.enabled && session?.brief?.orderId && switchesTopic(text)
      ? { ...session, brief: { ...session.brief, orderId: undefined } }
      : session
  const plans = agent?.topic?.enabled
    ? scopedTurn(agent.topic, state, text, session, (input, context, transferOnly) =>
        planUnscoped(state, agent, input, context, undefined, transferOnly, opening),
      )
    : planUnscoped(state, agent, text, session, search)
  if (agent?.topic?.enabled) for (const plan of plans) checkDirectAnswer(plan, text, search)
  // Check the customer's original words, never a topic filter's synthetic
  // input. A flow may reach an external tool after several built-in steps.
  const candidates = plans.filter(({ intent }) => unconfirmedDemoOrder(intent))
  if (candidates.length && orderNumbers(revisedText(text, state.interruption)).includes(demoOrder)) {
    for (const { intent } of candidates) intent.orderIdConfirmed = true
  } else if (
    candidates.some((p) =>
      p.calls.some((step) => state.capabilities.find((c) => c.id === step.id)?.kind !== 'builtin'),
    )
  ) {
    for (const plan of candidates) {
      delete plan.intent.entities.orderId
      if (plan.intent.status !== 'matched') continue
      plan.intent.status = 'missing'
      plan.intent.reason = '请提供需要办理的订单号。'
      plan.steps.push(plan.intent.reason)
      plan.calls = []
      plan.waitMs = 0
      plan.reply = plan.model = plan.handoff = undefined
    }
  }
  if (
    agent?.assistance?.feedback &&
    plans.length === 1 &&
    plans[0].intent.status === 'unknown' &&
    !plans[0].reply &&
    !session?.brief &&
    !session?.simulation &&
    !session?.fork &&
    !session?.sandbox &&
    dialogueAct(text, state.interruption) === 'normal' &&
    !session?.intents.some((i) => i.status === 'missing' && !i.contextClosed)
  ) {
    const learned = reviewedRead(state.badCases, agentId, text)
    if (learned && orderNumbers(text).includes(learned.orderId)) {
      const plan = assistedRead(state, agent, text, learned.type, learned.orderId, learned.count)
      if (plan) return [plan]
    }
  }
  return plans
}

function planUnscoped(
  state: State,
  agent: Agent | undefined,
  text: string,
  session?: Session,
  search?: KnowledgeSearch,
  transferOnly = false,
  origin = session,
): Plan[] {
  const brief = origin?.brief
  const correcting = dialogueAct(text, state.interruption) === 'correct'
  const open = correcting ? [] : openRequests(session)
  const ids = orderNumbers(
    correcting && englishDenial.test(text) ? revisedText(text, state.interruption) : text,
  )
  const slotOnly =
    !!ids.length &&
    /^(?:继续|刚才的?|之前的?)?\s*(?:订单(?:编?号)?|单号|order(?:\s+(?:number|no\.?))?|#)?\s*(?:为|是|:|：)?\s*[a-z0-9_-]{3,37}\s*[。！!.]?$/i.test(
      text.normalize('NFKC').trim(),
    )
  const addressOnly =
    !ids.length &&
    /省|区|市|路|街|道|县|巷|栋|号楼/.test(text) &&
    !/查|看|物流|快递|退款|取消|运费|营业|保修/.test(text)
  const target = open.find(
    (i) =>
      (slotOnly && !i.entities.orderId) ||
      (addressOnly && (i.type === 'order.address' || i.missingSlot === 'address') && !i.entities.address),
  )
  const recent = session?.intents.findLast(
    (i) => !i.contextClosed && !['provisional', 'cancelled', 'unknown', 'blocked'].includes(i.status),
  )
  // Explicit new requests don't answer a pending clarification merely by
  // mentioning another order. Only slot replies inherit a suspended write.
  const unresolved = open[0]
  const competing =
    unresolved?.competing && unresolved.disambiguation
      ? open.filter((i) => i.competing && i.messageId === unresolved.messageId)
      : []
  // Do not allow the last alternative to become the default context. Only
  // the explicitly repeated action can recover a shared customer-supplied ID.
  const alternate =
    competing.length && !ids.length && !correcting
      ? competing.find((i) =>
          state.rules.some(
            (r) => r.enabled && r.id === i.ruleId && keywordScore(text.toLowerCase(), r.keywords),
          ),
        )
      : undefined
  const shared =
    alternate?.entities.orderId && competing.every((i) => i.entities.orderId === alternate.entities.orderId)
      ? { ...alternate, status: 'completed' }
      : undefined
  const previous = competing.length
    ? shared
    : (target ??
      (recent?.status === 'missing' &&
      !correcting &&
      !slotOnly &&
      !addressOnly &&
      /查|看|物流|快递|进度|状态/.test(text)
        ? undefined
        : recent))
  const topic = knowledgeTopic(text)
  const intents = hypotheses(state, rejectedTopic.test(text) ? topic : text, previous)
  if (transferOnly && agent) {
    const human = intents.find((i) => i.type === 'human.transfer' && i.capabilityId === 'human.transfer')
    if (!human) return []
    human.entities = {}
    delete human.disambiguation
    delete human.competing
    human.status = 'recognized'
    return arrange(
      state,
      [compile(state, { ...agent, flowId: undefined }, human, '转接人工客服', brief)],
      [],
      text,
    )
  }
  // Replying with a slot or a bare confirmation does not select one of
  // several alternatives. Re-issue the same group, retaining a supplied ID
  // for a later explicit restatement, without compiling any candidate.
  if (
    competing.length &&
    unresolved.disambiguation &&
    (slotOnly ||
      (addressOnly && !alternate) ||
      /^(?:是|是的|好|好的|对|确认|同意|可以|yes|ok)[。！？.!?]?$/i.test(text.trim()))
  ) {
    const repeated = competing.map((i) => ({
      id: randomUUID(),
      type: i.type,
      ruleId: i.ruleId,
      capabilityId: i.capabilityId,
      risk: i.risk,
      confidence: i.confidence,
      createdAt: Date.now(),
      revision: 1,
      status: 'missing',
      orderIdConfirmed: slotOnly ? true : i.orderIdConfirmed,
      entities: { ...i.entities, ...(slotOnly && { orderId: ids[0] }) },
    }))
    clarify(repeated, unresolved.disambiguation.reason, '请明确需要办理哪项业务。')
    return arrange(
      state,
      repeated.map((intent) => ({ intent, calls: [], steps: ['请明确需要办理哪项业务。'], waitMs: 0 })),
      open,
      text,
    )
  }
  if (target && slotOnly) {
    // One number can complete several linked reads for the same turn. Never
    // reuse it for independent turns or silently choose between competing writes.
    for (const pending of open) {
      if (
        !target.messageId ||
        pending.messageId !== target.messageId ||
        pending.entities.orderId ||
        intents.some((i) => i.type === pending.type)
      )
        continue
      const next = hypotheses(state, text, pending).find((i) => i.type === pending.type)
      if (next) intents.push(next)
    }
  }
  const informational =
    isPolicyQuestion(text) &&
    intents.every((i) => /^(?:order\.|logistics\.|knowledge\.query$|unknown$)/.test(i.type))
  // Preserve explicit business requests. A knowledge hit may only propose the
  // authorized read capability, never an arbitrary tool or a write action.
  let lookup: ReturnType<typeof resolveAnswer> | undefined
  if (informational || (intents.length === 1 && intents[0].type === 'unknown' && search && topic)) {
    const rule = state.rules.find(
      (r) => r.enabled && r.type === 'knowledge.query' && r.capabilityId === 'knowledge.query',
    )
    if (informational && !rule) {
      const intent = {
        ...intents[0],
        type: 'knowledge.query',
        status: 'blocked',
        reason: '未启用知识咨询',
        entities: {},
        capabilityId: undefined,
        ruleId: undefined,
      }
      return arrange(state, [{ intent, steps: [intent.reason], calls: [], waitMs: 0 }], open, text)
    }
    if (rule && !informational) lookup = resolveAnswer(search, text)
    if (rule && (informational || lookup?.hit || lookup?.evidenceReview)) {
      intents.length = 1
      delete intents[0].disambiguation
      delete intents[0].competing
      Object.assign(intents[0], {
        type: rule.type,
        entities: {},
        ruleId: rule.id,
        capabilityId: rule.capabilityId,
        risk: rule.risk,
        status: 'recognized',
        reason: undefined,
        confidence: 0.9,
      })
    }
  }
  // Keep the knowledge input local to its own clause. A question about a
  // refund policy must not become a refund request when paired with a query.
  let actionText = revisedText(text, state.interruption)
  const clauses = actionText
    .split(/[,，。;；!?！？]|(?:另外|同时|顺便|以及|还有)/)
    .map((s) => s.trim())
    .filter(Boolean)
  let knowledgeText: string | undefined
  if (clauses.length > 1 && clauses.length <= 16 && !correcting && !rejectedTopic.test(text)) {
    const knowledge = state.rules.find(
      (r) => r.enabled && r.type === 'knowledge.query' && r.capabilityId === 'knowledge.query',
    )
    const info = clauses.filter(
      (c) =>
        isPolicyQuestion(c) || knowledge?.keywords.some((k) => c.toLowerCase().includes(k.toLowerCase())),
    )
    const work = clauses.filter((c) => !info.includes(c)).join('，')
    if (info.length && work && /查|看|快递|物流|包裹|取消|改地址|退款|转人工/.test(work)) {
      const others = hypotheses(state, work, previous).filter(
        (i) => !['unknown', 'knowledge.query'].includes(i.type),
      )
      if (others.length && !isPolicyQuestion(work)) {
        actionText = work
        knowledgeText = info.join('，')
        intents.splice(0, intents.length, ...others, {
          type: 'knowledge.query',
          id: randomUUID(),
          revision: 1,
          createdAt: Date.now(),
          entities: {},
          confidence: 0.9,
          ruleId: knowledge?.id,
          capabilityId: knowledge?.capabilityId,
          risk: knowledge?.risk ?? 'low',
          status: knowledge ? 'recognized' : 'blocked',
        })
      }
    }
  }
  // Match both sides independently so generic-order suppression in a
  // logistics request cannot hide a genuine order-vs-delivery choice.
  let choice = false
  let alternativeReads = false
  if ((!informational || knowledgeText) && alternatives.test(actionText)) {
    const sides = actionText
      .split(alternatives, 9)
      .map((part) =>
        hypotheses(state, part).filter(
          (i) =>
            i.type !== 'unknown' &&
            !(i.type === 'order.query' && !/查|看|进度|状态|发货|order status/i.test(part)),
        ),
      )
      .filter((part) => part.length)
    alternativeReads = sides.length > 1
    const choices = new Map(sides.flat().map((i) => [i.type, i]))
    if (sides.length > 1 && choices.size > 1) {
      choice = true
      for (const [type, i] of choices) if (!intents.some((item) => item.type === type)) intents.push(i)
    }
  }
  // A scoped read can carry its own order ID. Keep ambiguous or compound
  // writes in clarification, including multiple changes on separate orders.
  if (
    ids.length > 1 &&
    ids.length <= 8 &&
    !alternativeReads &&
    clauses.length <= 16 &&
    !correcting &&
    !informational &&
    !knowledgeText &&
    intents.every((i) => ['order.query', 'logistics.query'].includes(i.type))
  ) {
    const reads = clauses.flatMap((c) => {
      const matches = hypotheses(state, c)
      return matches.length === 1 ? matches : []
    })
    if (
      reads.length === clauses.length &&
      reads.length === ids.length &&
      new Set(reads.map((i) => i.entities.orderId)).size === ids.length &&
      reads.every(
        (i) => i.entities.orderId && ['order.query', 'logistics.query'].includes(i.type) && i.risk === 'low',
      )
    ) {
      intents.splice(0, intents.length, ...reads)
    }
  }
  if (intents.length > 8) {
    const intent = {
      ...intents[0],
      type: 'unknown',
      status: 'missing',
      disambiguation: {
        reason: 'competing' as const,
        candidates: [...new Set(intents.map((i) => i.type))].slice(0, 8),
      },
      reason: '本次请求超过八项，请分开描述。',
      ruleId: undefined,
      capabilityId: undefined,
      entities: {},
    }
    return arrange(state, [{ intent, steps: [intent.reason], calls: [], waitMs: 0 }], open, text)
  }
  // An ambiguous request must not create competing write proposals.
  const writes = intents.filter((i) => isWrite(i.type) || isWrite(i.capabilityId ?? ''))
  const address = intents.some((i) => i.type === 'order.address' || i.capabilityId === 'order.address')
  if (choice) clarify(intents, 'choice', '请明确选择一项业务，或说明是否需要分别办理。')
  else if (intents.some((i) => i.disambiguation?.reason === 'collision'))
    clarify(intents, 'collision', '同一说法对应多项业务，请具体说明想办理哪一项。')
  else if (writes.length > 1) clarify(intents, 'competing', '检测到多个变更请求，请先确认需要办理哪一项。')
  else if (address && ambiguousAddress(actionText, addressOnly)) {
    for (const i of intents) delete i.entities.address
    clarify(intents, 'slots', '请明确提供一个新的收货地址。')
  } else if (ids.length > 1 && intents.some((i) => i.status === 'missing'))
    clarify(intents, 'slots', '检测到多个订单号，请每次指定一个订单号。')
  else if (
    (slotOnly || (addressOnly && !alternate)) &&
    open.some((i) => i.competing && intents.some((intent) => intent.type === i.type))
  )
    clarify(intents, 'competing', '请明确需要办理的变更业务。')
  const plans = intents.map((intent) => {
    const inputText = intent.type === 'knowledge.query' ? knowledgeText : undefined
    if (intent.status === 'blocked') {
      intent.reason = '未启用知识咨询'
      return { intent, steps: [intent.reason], calls: [], waitMs: 0 }
    }
    const plan = compile(state, agent, intent, inputText || text, brief)
    if (brief?.orderId && !correcting && !ids.length && intent.missingSlot === 'orderId') {
      const read = openingRead(state, origin, intent, text, (next) =>
        compile(state, agent, next, text, brief),
      )
      if (read) return read
    }
    if (
      ids.length > 1 &&
      plan.calls.some((c) => !['order.query', 'logistics.query', 'knowledge.query'].includes(c.id))
    ) {
      clarify([intent], 'slots', '检测到多个订单号，请每次指定一个订单号。')
      return { intent, steps: [...plan.steps, intent.reason!], calls: [], waitMs: 0 }
    }
    if (inputText) plan.inputText = inputText
    if (
      (inputText || (informational && !knowledgeText)) &&
      plan.calls.some((call) => call.id !== 'knowledge.query')
    ) {
      intent.status = 'blocked'
      intent.reason = '政策咨询仅允许读取知识'
      return { intent, steps: [...plan.steps, intent.reason], calls: [], waitMs: 0 }
    }
    checkDirectAnswer(plan, text, search, inputText ? undefined : lookup)
    return plan
  })
  // Changing an order number while explicitly choosing a business action
  // still settles the old alternatives. Do not revive an older ambiguous
  // change when a bare order number arrives in a later turn.
  for (const { intent } of plans) {
    if (intent.disambiguation || intent.status === 'blocked') continue
    const previous = open.find((i) => i.competing && i.disambiguation && i.type === intent.type)
    if (previous && !intent.resumesId) intent.resumesId = previous.id
  }
  return arrange(state, plans, open, text)
}

// A bare "no" has a scope only while the preceding write is missing
// information. History replay needs the same scope without re-planning.
export function withdrawalScope(
  session: Session,
  text: string,
  act: ReturnType<typeof dialogueAct>,
  switching: boolean,
) {
  const scoped =
    !switching && (act === 'correct' || act === 'normal') ? refusedIntents(text, session) : undefined
  if (act === 'stop' || act === 'correct' || switching || scoped) return { scoped }
}

// Runtime and a side-effect-free preview must agree on whether this turn
// only retracts a request. A correction may also contain a replacement.
export function planWithdrawal(
  state: State,
  session: Session,
  text: string,
  act: ReturnType<typeof dialogueAct>,
  switching: boolean,
  search?: KnowledgeSearch,
) {
  const scope = withdrawalScope(session, text, act, switching)
  if (!scope) return
  const plans =
    !switching && act === 'correct' && revisedText(text, state.interruption)
      ? planTurn(state, session.agentId, text, session, search)
      : []
  return {
    ...scope,
    plans,
    confirmationOnly: !switching && plans.every((p) => p.intent.type === 'unknown' && !p.intent.topic),
  }
}

export function planPreview(
  state: State,
  agentId: string,
  text: string,
  search?: (text: string) => import('../knowledge.ts').Match[],
) {
  const [{ intent, steps, nodeIds }, ...others] = planTurn(state, agentId, text, undefined, search)
  return {
    intent,
    intents: [intent, ...others.map((p) => p.intent)],
    nodeIds,
    steps: [...steps, ...others.flatMap((p) => p.steps)],
  }
}
