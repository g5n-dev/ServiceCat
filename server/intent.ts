import { reviewedRead, readableRule, readConfidence } from './readFeedback.ts'
import { inScope, openingRead, tighten } from './brief.ts'
import { isWrite, needsApproval } from '../capabilityRules.ts'
import { alternatives, ambiguousAddress, clarify, distinguish } from './intentAmbiguity.ts'
import { missingSlot } from './intentSlots.ts'
import { arrange, openRequests } from './intentOrder.ts'
import { englishDenial, keywordScore } from '../intentTerms.ts'
import { scopedTurn, switchesTopic } from './topic.ts'
import {
  feeSignals,
  clarifyFeeOrder,
  feeDecisions,
  hasFeeAntecedent,
  unresolvedAcceptance,
} from './feeDecision.ts'
import { staleQuote } from './feeQuote.ts'
import { confirmsFee } from './orderConsultation.ts'
import {
  clauseBoundary,
  consentRead,
  completedQuestion,
  feeClarificationCue,
  orderLimit,
} from './orderConsent.ts'
import {
  describeInquiry,
  selectInquiryOrder,
  splitInquiryReads,
  followUpInquiry,
  deferredOperation,
} from './inquiryScope.ts'
import { withdrawalInquiry } from './withdrawalAnswer.ts'
import { ruleOperation, resultOperation } from './orderInquiry.ts'
import { feeChange, feeClarification, feeContext, feeFollowUp } from './feeFollowUp.ts'
import { acceptedFeeRequest, consultationKind } from './orderConsultation.ts'
import { withholdsChange } from './submissionScope.ts'
import { ordinalWithdrawal } from './ordinalWithdrawal.ts'
import { withoutReceiptOrdinal } from './receiptSelection.ts'
import { prepareInquiry } from './receiptInquiry.ts'
import {
  orderCondition,
  unconditionalRequest,
  conditionError,
  unsupportedCondition,
  externalCondition,
  conditionChanged,
} from './orderCondition.ts'
import { checkOrderReply, missingPriorRequest } from './orderReply.ts'
import { boundOperation, orderBindingError } from './orderConnector.ts'
import { isOrderWrite, orderWriteError } from './orderWritePolicy.ts'
import { conditionMatches, indexFlow, parseCondition, type FlowTrace } from '../flowRules.ts'
import {
  answersOrderSlot,
  extractAddress,
  explicitQuery as queryTerms,
  identifiedOrderClause,
  orderNumbers,
  orderReference,
  orderStatusQuestion,
  previousOrder,
  unboundOtherOrder,
  unclearOrder,
} from './orderReference.ts'
import {
  declinesOrderReply,
  parseSpeech,
  expandOrderNo,
  refusedOrders,
  replacementText,
  revisedText,
} from './refusal.ts'
export { dialogueAct, isCorrection, refusedIntents, revisedText } from './refusal.ts'
import {
  batchOrderInput,
  hasActiveBatchWrite,
  parseBatchReference,
  resolveBatchOrders,
} from './batchReference.ts'
import { previousInput, repeatsInquiry, resumeKind } from './turnResume.ts'
import { dialogueAct, refusedIntents } from './refusal.ts'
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
import { classifySpeech, interruptionFor, type Interruption } from '../speech.ts'
import type { Agent, Flow, FlowNode, Intent, Policy, Session, State, TurnCaseInfo } from '../shared.ts'
import { inactivePlan, missingPlan, type Plan } from './intentPlan.ts'
export type { Plan, Step } from './intentPlan.ts'
export { isWrite, orderNumbers, extractAddress }

export function isConditionalCancel(text: string) {
  return !!orderCondition(text)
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

type Classification = ReturnType<typeof import('./turnPlanning.ts').classifyInput>

// Analyze each utterance once. Only a real subclause needs a new analysis.
function analyzeInput(raw: string, config: Interruption, rules: State['rules'], input?: Classification) {
  const original = input?.text === raw && rules === input.rules ? input : undefined
  const { act, parts } = original ?? parseSpeech(raw, config, rules)
  const correcting = act === 'correct'
  const text = correcting
    ? replacementText(raw, parts)
    : ((!original?.facts || original.facts.feeCue ? completedQuestion(raw) : undefined) ?? raw.trim())
  const condition = original && text === raw ? original.condition : orderCondition(text)
  // A correction or a topic filter can replace the raw input. Never
  // apply facts about the rejected clause to its replacement.
  const facts = text === raw ? original?.facts : undefined
  const reference = facts?.reference ?? orderReference(text)
  const another = facts?.another ?? unboundOtherOrder(text, reference.ids)
  return { text, correcting, parts, condition, reference, another, facts }
}

function inquiryRule(state: State) {
  return state.rules.find((r) => r.enabled && r.type === 'order.query' && r.capabilityId === 'order.query')
}

function blockedInquiry(inquiryFor: Intent['inquiryFor'], entities: Intent['entities']): Intent {
  return {
    id: randomUUID(),
    type: 'order.query',
    inquiryFor,
    inquiryResult: 'unavailable',
    revision: 1,
    status: 'blocked',
    confidence: 0,
    risk: 'low',
    entities,
    createdAt: Date.now(),
    reason: '未启用内置订单查询规则。',
  }
}

type Prior = Pick<Intent, 'type' | 'entities' | 'status' | 'inquiryFor' | 'missingSlot' | 'briefOrder'> & {
  orderIdConfirmed?: unknown
}
function hypotheses(
  state: State,
  raw: string,
  previous?: Prior,
  analysis = analyzeInput(raw, state.interruption, state.rules),
  followUp?: Intent['inquiryFor'] | 'clarify',
): Intent[] {
  const { text, correcting, reference, another } = analysis
  const lower = text.toLowerCase()
  const { ids: orders, ambiguous, slotOnly } = reference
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
  else if (yesterday && !orders.length && !ambiguous && !another) entities.orderId = demoOrder
  else if (
    !correcting &&
    !ambiguous &&
    !another &&
    !orders.length &&
    prior?.entities.orderId &&
    !prior.briefOrder &&
    !/另外|其他|另.*单|今天|前天|上周|换一/.test(text)
  ) {
    entities.orderId = prior.entities.orderId
  }
  if (address) entities.address = address
  const { condition } = analysis
  if (condition && condition !== 'unsupported') entities.shipping_status = condition
  const hits: { rule: State['rules'][number]; score: number }[] = []
  let index = 0
  for (const rule of state.rules) {
    if (!rule.enabled) continue
    const score = analysis.facts
      ? analysis.facts.score(index++, rule.keywords)
      : keywordScore(lower, rule.keywords)
    if (score) hits.push({ rule, score })
  }
  if (hits.length > 1) hits.sort((a, b) => b.rule.priority - a.rule.priority || b.score - a.score)
  const { hits: matches, collision } = distinguish(hits, lower)
  // "退掉" can mean cancellation or a refund. It cannot grant either
  // action. A separate order's explicit lookup may still proceed.
  if (/退掉/.test(text) && !/退款|取消订单/.test(text))
    return [
      {
        id: randomUUID(),
        type: 'order.query',
        revision: 1,
        status: 'missing',
        entities,
        risk: 'low',
        confidence: 0,
        createdAt: Date.now(),
        reason: '您想取消订单还是申请退款？请一起说明业务和完整订单号。',
      },
    ]
  const statusRule = matches.find(
    ({ rule }) => ruleOperation(rule, state.rules) && orderStatusQuestion(text, rule),
  )
  const inquiry = statusRule
    ? ruleOperation(statusRule.rule, state.rules)
    : slotOnly && prior?.inquiryFor && prior.status === 'missing'
      ? prior.inquiryFor
      : (resultOperation(text) ?? (followUp === 'clarify' ? undefined : followUp))
  if (!inquiry && followUp === 'clarify' && matches.every(({ rule }) => rule.type === 'order.query'))
    return [
      {
        id: randomUUID(),
        type: 'order.query',
        revision: 1,
        confidence: 0.9,
        entities,
        status: 'missing',
        risk: 'low',
        createdAt: Date.now(),
        reason: describeInquiry,
      },
    ]
  if (
    inquiry === 'order.address' &&
    !entities.address &&
    (slotOnly || followUp === inquiry) &&
    prior?.inquiryFor === inquiry &&
    (!prior.entities.orderId || prior.entities.orderId === entities.orderId) &&
    prior.entities.address
  )
    entities.address = prior.entities.address
  if (inquiry === 'order.address' && entities.address)
    entities.address = entities.address
      .replace(/(?:了[吗么没嘛吧]|了没有|有没有改好|改好了没|生效了吗)$/, '')
      .trim()
  const checkingStatus = !!inquiry
  // A capability question about a custom service retains its business
  // label for discovery. It opens neither an order lookup nor a write
  // slot that the next message could accidentally complete.
  const aliasQuestion =
    checkingStatus &&
    !orders.length &&
    matches.length === 1 &&
    !isOrderWrite(matches[0].rule.type) &&
    /能否|能不能|可以|能/.test(text)
  if (checkingStatus && !aliasQuestion) {
    // Keep the status word from pulling an existing write slot into the
    // query. Only the explicitly configured read may service this turn.
    const query = inquiryRule(state)
    if (!query) return [blockedInquiry(inquiry, entities)]
    matches.length = 0
    matches.push({ rule: query, score: 3 })
  }
  const explicitQuery =
    checkingStatus ||
    queryTerms.test(text) ||
    (orders.length > 0 &&
      /\b(?:shipping|delivery|package) (?:status |update )?(?:for |of |on )?\w*\d/i.test(text))
  // Correcting the order number can continue a pending operation. Asking
  // to look it up explicitly must never inherit the previous write verb.
  const previousRule =
    prior &&
    !explicitQuery &&
    (orders.length || address || yesterday) &&
    state.rules.find((r) => r.enabled && r.type === prior.type)
  if (
    previousRule &&
    ((!isWrite(previousRule.type) && !ruleOperation(previousRule, state.rules)) ||
      answersOrderSlot(text, slotOnly, correcting ? state.interruption.corrections : undefined) ||
      (previousRule.type === 'order.address' && address)) &&
    !englishDenial.test(expandOrderNo(raw)) &&
    (prior?.status === 'missing' ||
      (correcting && orders.length && prior?.status !== 'completed' && (!matches.length || slotOnly))) &&
    matches.every((m) => m.rule.type === 'order.query')
  ) {
    if (!entities.shipping_status && prior.entities.shipping_status)
      entities.shipping_status = prior.entities.shipping_status
    if (!entities.address && !correcting && prior.entities.address) entities.address = prior.entities.address
    matches.unshift({ rule: previousRule, score: 3 })
  }
  if (!matches.length && orders.length && (explicitQuery || slotOnly)) {
    const query = state.rules.find((r) => r.enabled && r.type === 'order.query')
    if (query) matches.push({ rule: query, score: 2 })
  }
  const hasSpecific = matches.some((m) => m.rule.type !== 'order.query')
  const seen = new Set<string>()
  const results: Intent[] = []
  for (const { rule, score } of matches) {
    const sameTerm = collision?.has(rule.type)
    if (seen.has(rule.type) || (!sameTerm && rule.type === 'order.query' && hasSpecific && !explicitQuery))
      continue
    if (
      !sameTerm &&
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
      ...(inquiry && rule.type === 'order.query' && { inquiryFor: inquiry }),
      status: 'recognized',
      createdAt: Date.now(),
      entities: { ...entities },
      risk,
      capabilityId: rule.capabilityId,
      ruleId: rule.id,
      confidence: Math.min(99, (score >= 3 ? 91 : score === 2 ? 86 : 72) + (entities.orderId ? 6 : 0)) / 100,
    }
    if (
      another &&
      ((inquiry && !previousOrder.test(text) && unboundOtherOrder(withoutReceiptOrdinal(text), orders)) ||
        isWrite(rule.type) ||
        ruleOperation(rule, state.rules))
    ) {
      delete current.entities.orderId
      current.status = 'missing'
      current.reason = '请提供另一笔订单的完整订单号。'
    }
    if (
      !orders.length &&
      !yesterday &&
      current.entities.orderId === demoOrder &&
      prior?.orderIdConfirmed === true
    )
      current.orderIdConfirmed = true
    if (ambiguous && (/^(?:order|logistics)\./.test(rule.type) || ruleOperation(rule, state.rules))) {
      current.status = 'missing'
      current.reason = unclearOrder
    }
    if (orders.length > 1) {
      current.status = 'missing'
      current.reason = '检测到多个订单号，请每次指定一个订单号。'
    }
    if (aliasQuestion) {
      current.status = 'blocked'
      current.reason = '这是业务咨询，尚未办理。请说明需要了解的内容或明确要办理的操作。'
      current.entities = {}
      delete current.orderIdConfirmed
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

// A single, explicitly requested mutation may accompany independent
// lookups. Reapply this assignment to legacy approvals before dispatch.
export function independentOrderInputs(state: State, text: string, ids: string[]) {
  if (
    ids.length < 2 ||
    ids.length > 8 ||
    /如果|假如|要是|前提|若|否则|才|\b(?:if|unless|otherwise)\b/i.test(text)
  )
    return
  const clauses = text
    .split(/[,，。;；!?！？]|(?:同时|顺便|以及|还有)/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (clauses.length !== ids.length) return
  const assigned: { intent: Intent; input: string }[] = []
  let mutations = 0
  for (const input of clauses) {
    const candidates = hypotheses(state, input)
    const [intent] = candidates
    if (
      candidates.length !== 1 ||
      intent.status !== 'recognized' ||
      !ids.includes(intent.entities.orderId) ||
      isPolicyQuestion(input)
    )
      return
    if (ruleOperation(intent, state.rules)) {
      if (++mutations > 1 || isConditionalCancel(input) || /(?:吗|么|嘛|呢|如何|怎么|能否|可否)/.test(input))
        return
    } else if (
      !['order.query', 'logistics.query'].includes(intent.type) ||
      intent.risk !== 'low' ||
      !(queryTerms.test(input) || orderStatusQuestion(input) || intent.type === 'logistics.query')
    )
      return
    assigned.push({ intent, input })
  }
  // A correction following an inquiry is ambiguous: the new number may
  // correct the question rather than authorize a second order change.
  if (assigned.some(({ intent }) => intent.inquiryFor) && /改为|改成|换成|换为|更正|instead/i.test(text))
    return
  if (mutations === 1 && new Set(assigned.map(({ intent }) => intent.entities.orderId)).size === ids.length)
    return assigned
}

function blocked(plan: Plan, reason: string, status = 'blocked') {
  plan.calls = []
  delete plan.externalOrder
  plan.waitMs = 0
  plan.reply = plan.model = plan.handoff = undefined
  plan.steps.push(reason)
  plan.intent.status = status
  plan.intent.reason = reason
  return plan
}

function halt(plan: Plan, reason: string, status = 'blocked'): Plan {
  const { intent } = plan
  intent.status = status
  intent.reason = reason
  return {
    intent,
    steps: [...plan.steps, reason],
    calls: [],
    waitMs: 0,
    flowName: plan.flowName,
    nodeIds: plan.nodeIds,
    edgeIds: plan.edgeIds,
    conditions: plan.conditions,
    testedSlots: plan.testedSlots,
  }
}

// Edges and trigger order are structural. Conditions, capabilities
// and approval decisions are still evaluated for every individual plan.
export function indexRoute(flow: Flow) {
  const triggers = flow.nodes.filter((node) => node.type === 'trigger')
  return { flow, triggers, ...indexFlow(flow) }
}

function compile(
  state: State,
  agent: Agent | undefined,
  intent: Intent,
  text: string,
  condition: ReturnType<typeof orderCondition> = orderCondition(text),
  route = indexRoute,
  brief?: Session['brief'],
): Plan {
  const plan: Plan = { intent, steps: ['识别 · ' + intent.type], calls: [], waitMs: 0 }
  if (!agent?.enabled) return blocked(plan, '智能体未启用')
  const limited = !inScope(brief, intent)
  if (limited && intent.type !== 'human.transfer') return blocked(plan, '该意图不在本次会话的受理范围内')
  if (intent.status === 'missing') return blocked(plan, intent.reason!, 'missing')
  const policy = effectivePolicy(state, agent.id, brief)
  if (intent.status !== 'unknown' && intent.confidence < policy.minConfidence)
    return blocked(plan, '意图得分未达到策略阈值')
  const flow = agent.flowId && state.flows.find((x) => x.id === agent.flowId && x.enabled)
  if (agent.flowId && !flow) return blocked(plan, '智能体绑定的流程未启用')
  let approval = policy.approval === 'all' || intent.risk !== 'low' || isWrite(intent.type)
  if (flow) {
    plan.flowName = flow.name
    const graph = route(flow)
    const { triggers } = graph
    let node: FlowNode | undefined =
      triggers.find((n) => n.value.trim() === intent.type) ?? triggers.find((n) => n.value.trim() === '*')
    if (!node) return blocked(plan, '流程未配置该意图的触发器')
    const seen = new Set<string>()
    while (node) {
      if (seen.has(node.id)) return blocked(plan, '流程中存在循环')
      seen.add(node.id)
      ;(plan.nodeIds ??= []).push(node.id)
      const current: FlowNode = node
      const value = current.value.trim()
      plan.steps.push(current.label || current.type)
      let next = graph.outgoing.get(current.id) ?? []
      switch (current.type) {
        case 'condition': {
          const check = parseCondition(value, state.rules)
          if (typeof check === 'string') return blocked(plan, check)
          const branch = conditionMatches(check, intent, text) ? 'yes' : 'no'
          if (['orderId', 'address', 'order_time', 'shipping_status'].includes(check.field)) {
            ;(plan.testedSlots ??= []).push({ nodeId: current.id, field: check.field })
          }
          ;(plan.conditions ??= []).push({
            nodeId: current.id,
            expression: value,
            branch,
            ...(check.field === 'risk' && { evaluatedRisk: intent.risk }),
          })
          next = next.filter((e) => e.branch === branch)
          if (!next.length) return blocked(plan, '条件分支未连接 · ' + branch)
          break
        }
        case 'approval':
          approval = true
          break
        case 'wait': {
          const ms = Number(value)
          if (!Number.isInteger(ms) || ms < 0 || ms > 30000) return blocked(plan, '等待时长无效')
          plan.waitMs += ms
          break
        }
        case 'capability':
          plan.calls.push({ id: value || intent.capabilityId || '', approval, waitMs: plan.waitMs })
          plan.waitMs = 0
          break
        case 'reply':
          plan.reply = value
          break
        case 'model':
          plan.model = value || undefined
          break
        case 'handoff':
          plan.handoff = value || undefined
          break
      }
      if (next.length > 1) return blocked(plan, '存在多条出边，执行顺序不明确')
      if (!next.length) break
      ;(plan.edgeIds ??= []).push(next[0].id)
      node = graph.byId.get(next[0].target)
      if (!node) return blocked(plan, '找不到下一个流程节点')
    }
    if (!plan.calls.length && !plan.reply && plan.model === undefined && plan.handoff === undefined)
      return blocked(plan, '流程没有可执行节点')
  } else if (intent.capabilityId) {
    plan.calls.push({ id: intent.capabilityId, approval, waitMs: 0 })
  } else if (intent.status === 'unknown') return blocked(plan, '没有匹配的意图规则', 'unknown')
  else return blocked(plan, '意图未映射能力')
  if (
    limited &&
    (plan.model !== undefined ||
      (!plan.calls.length && plan.handoff === undefined) ||
      plan.calls.some((step) => !inScope(brief, intent, step.id)))
  )
    return blocked(plan, '该意图不在本次会话的受理范围内')
  for (const step of plan.calls) {
    if (!step.id) return blocked(plan, '意图未映射能力')
    if (intent.confidence < policy.minConfidence) return blocked(plan, '意图得分未达到策略阈值')
    const cap = state.capabilities.find((c) => c.id === step.id)
    if (!cap?.enabled || !agent.capabilityIds.includes(step.id))
      return blocked(plan, '能力未启用或未授权 · ' + step.id)
    if (cap.connectionId !== undefined) {
      try {
        // Previews and policy reports must reject the same disabled or
        // missing binding as dispatch, without decrypting its credentials.
        resolveCapability(state, cap)
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
        return blocked(plan, error.message)
      }
    }
    if (weights[cap.risk] > weights[intent.risk]) intent.risk = cap.risk
    // Never elevate an opening order number into a write. A read with
    // no supplied number stays missing even if its rule was misconfigured.
    if (
      !intent.entities.orderId &&
      (intent.type === 'order.query' || intent.type === 'logistics.query') &&
      isOrderWrite(cap.id)
    ) {
      intent.missingSlot = 'orderId'
      return blocked(plan, '请提供订单号，例如 SC20260518。', 'missing')
    }
    const mismatch = orderWriteError(state, intent, cap.id)
    if (mismatch) return blocked(plan, mismatch)
    if (cap.kind !== 'builtin') {
      const operation = boundOperation(state, cap, intent)
      if (operation) {
        const error = orderBindingError(state, cap, intent, operation)
        if (error) return blocked(plan, error)
        if (!intent.entities.orderId) return blocked(plan, '请提供订单号，例如 SC20260518。', 'missing')
        if (operation === 'order.address' && !intent.entities.address)
          return blocked(plan, '请提供新的收货地址。', 'missing')
        if (plan.externalOrder || plan.calls.some((c) => c !== step && isOrderWrite(c.id)))
          return blocked(plan, '流程重复请求同一订单变更，已阻止执行。')
        plan.externalOrder = { id: cap.id, operation }
        step.approval = true
      }
    }
    const problem = conditionError(intent, cap, condition)
    if (problem) return blocked(plan, problem)
    if (isOrderWrite(cap.id) && plan.calls.some((call) => call !== step && call.id === cap.id))
      return blocked(plan, '流程重复请求同一订单变更，已阻止执行。')
    const missing = missingSlot(cap, intent)
    if (missing) {
      intent.missingSlot = missing
      return blocked(
        plan,
        missing === 'orderId' ? '请提供订单号，例如 SC20260518。' : '请提供新的收货地址。',
        'missing',
      )
    }
    step.approval ||= needsApproval(cap)
    plan.steps.push(cap.name + (step.approval ? ' · 需审批' : ' · 允许执行'))
  }
  const unsupportedReply = checkOrderReply(plan, state)
  if (plan.replyPolicy && flow) {
    const kind =
      plan.replyPolicy === 'handoff'
        ? 'handoff'
        : plan.model !== undefined && !plan.calls.length
          ? 'model'
          : 'reply'
    const nodes = new Set(flow.nodes.filter((n) => n.type === kind).map((n) => n.id))
    plan.replyNodeId = plan.nodeIds?.findLast((id) => nodes.has(id))
  }
  if (unsupportedReply) return blocked(plan, unsupportedReply)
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

// A clarification can bind a unique prior application without naming
// the operation in this utterance. It grants no authority to read it.
// Keep the original text for every DSL condition and never feed the
// supplied order number back through an outstanding write slot.
export function planResolvedInquiry(
  state: State,
  session: Session,
  text: string,
  target: {
    operation: NonNullable<Intent['inquiryFor']> | 'logistics.query'
    orderId: string
    address?: string
    clause?: string
  },
  route = indexRoute,
): Plan[] {
  const agent = state.agents.find((a) => a.id === session.agentId)
  const { operation, clause } = target
  if (operation === 'logistics.query') {
    if (clause) {
      const plans = planTurn(state, session.agentId, clause, session, undefined, undefined, undefined, route)
      const [read] = plans
      if (
        plans.length === 1 &&
        read.intent.type === operation &&
        read.intent.entities.orderId === target.orderId &&
        !read.intent.resumesId &&
        !read.model &&
        read.handoff === undefined &&
        read.calls.every((c) => c.id === operation || c.id === 'order.query')
      ) {
        read.inputText = clause
        return plans
      }
    }
    return inactivePlan('请单独说明物流查询和完整订单号。')
  }
  const build = () => compileInquiry(state, agent, text, { ...target, operation }, route, session.brief)
  const plans = agent?.topic?.enabled ? scopedTurn(agent.topic, state, text, session, build) : build()
  if (clause) for (const plan of plans) if (plan.intent.inquiryFor) plan.inputText = clause
  return plans
}

function compileInquiry(
  state: State,
  agent: Agent | undefined,
  text: string,
  target: { operation: NonNullable<Intent['inquiryFor']>; orderId?: string; address?: string },
  route: typeof indexRoute,
  brief?: Session['brief'],
): Plan[] {
  const rule = inquiryRule(state)
  const entities = {
    ...(target.orderId && { orderId: target.orderId }),
    ...(target.address && { address: target.address }),
  }
  if (!rule) {
    const intent = blockedInquiry(target.operation, entities)
    return [{ intent, calls: [], steps: [intent.reason!], waitMs: 0 }]
  }
  const intent: Intent = {
    id: randomUUID(),
    type: rule.type,
    ruleId: rule.id,
    capabilityId: rule.capabilityId,
    inquiryFor: target.operation,
    status: target.orderId ? 'recognized' : 'missing',
    ...(!target.orderId && { reason: '请提供要核对的完整订单号，例如 SC20260518。' }),
    confidence: 0.97,
    risk: rule.risk,
    entities,
    revision: 1,
    createdAt: Date.now(),
  }
  const plan = compile(state, agent, intent, text, orderCondition(text), route, brief)
  prepareInquiry(state, plan)
  return arrange(state, [plan], [], text)
}

export function planTurn(
  state: State,
  agentId: string,
  text: string,
  session?: Session,
  search?: KnowledgeSearch,
  choice?: TurnCaseInfo['continuationChoice'],
  classification?: Classification,
  route = indexRoute,
): Plan[] {
  const speech = interruptionFor(state.interruption, session?.phone)
  const read =
    classification?.text === text ? classification.withdrawalRead : withdrawalInquiry(text, state.rules)
  if (read) {
    const agent = state.agents.find((a) => a.id === agentId)
    const build = () => compileInquiry(state, agent, text, read, route, session?.brief)
    return agent?.topic?.enabled ? scopedTurn(agent.topic, state, text, session, build) : build()
  }
  const signals = classification?.text === text ? classification.feeSignals : feeSignals(text)
  const decisions = signals?.parts && feeDecisions(text, state.rules, signals.parts)
  if (decisions) {
    if (!session || classification?.attached || classification?.switching)
      return inactivePlan(clarifyFeeOrder)
    if (decisions.requests.length && !hasFeeAntecedent(session)) {
      if (decisions.requests.length !== 1) return inactivePlan(clarifyFeeOrder)
      // Preserve the separate order that could not proceed even if
      // the withdrawal has a summary and there are no jobs to run.
      const denied = inactivePlan(staleQuote)
      denied[0].intent.entities.orderId = decisions.requests[0].orderId
      return denied
    }
    const plans: Plan[] = []
    for (const { input, orderId } of decisions.requests) {
      // Preserve each clause's policy, topic boundary, DSL branch and
      // prerequisites. No free-form tool, auto-approved mutation or
      // implicitly resumed slot may enter the grouped case.
      const part = planTurn(state, agentId, input, session, search, undefined, undefined, route)
      const [plan] = part
      const writes = plan.calls.filter((c) => isOrderWrite(c.id) || plan.externalOrder?.id === c.id)
      if (
        part.length !== 1 ||
        plan.intent.entities.orderId !== orderId ||
        plan.intent.status !== 'matched' ||
        plan.intent.resumesId ||
        writes.length !== 1 ||
        !writes[0].approval ||
        plan.calls.some((c) => c !== writes[0] && c.id !== 'order.query' && c.id !== 'logistics.query') ||
        plan.model ||
        plan.handoff !== undefined
      )
        return inactivePlan(clarifyFeeOrder)
      plan.inputText = input
      plan.intent.feeDecision = true
      plan.intent.rank = plans.length + 1
      plans.push(plan)
    }
    if (decisions.read) {
      const { input, orderId } = decisions.read
      const reads = planTurn(state, agentId, input, session, search, undefined, undefined, route)
      const [read] = reads
      if (
        reads.length !== 1 ||
        read.intent.entities.orderId !== orderId ||
        read.intent.inquiryFor ||
        !['order.query', 'logistics.query'].includes(read.intent.type) ||
        read.model ||
        read.handoff !== undefined ||
        read.calls.some((c) => c.id !== 'order.query' && c.id !== 'logistics.query')
      )
        return inactivePlan(clarifyFeeOrder)
      read.inputText = input
      if (text.trim().startsWith(input)) plans.unshift(read)
      else plans.push(read)
      plans.forEach((p, n) => (p.intent.rank = n + 1))
    }
    return plans
  }
  if (signals?.withdrawal) return inactivePlan('请核对原申请及费用授权，本次未提交新的变更。', 'unknown')
  if (
    signals?.acceptance &&
    unresolvedAcceptance(text, state.rules) &&
    !orderLimit(text, state.rules) &&
    !/[?？]|(?:多少|怎么收|是否|需要|能否|吗|问一下)/.test(text)
  )
    return inactivePlan(clarifyFeeOrder)
  if (signals?.prior && confirmsFee(text, state.rules) && !hasFeeAntecedent(session))
    return inactivePlan(staleQuote)
  // Standalone previews run without the live interaction controller.
  // Do not enter a wildcard flow for a control or acknowledgement.
  if (
    classification?.text === text
      ? classification.withdrawal !== undefined || classification.declining
      : ordinalWithdrawal(text) !== undefined || declinesOrderReply(text)
  )
    return inactivePlan('本轮未请求新操作。', 'unknown')
  if (!session) {
    const act = classifySpeech(text, speech)
    if (act === 'backchannel' || act === 'stop')
      return inactivePlan('本轮为对话控制或简短回应，未发起业务操作。', 'unknown')
  }
  if (!classification && feeClarificationCue(text)) {
    const warning = feeClarification(text, !!session?.intents.at(-1)?.feeContext)
    const previous = session?.intents.at(-1)?.feeContext
    if (warning && !(previous && feeChange(text, previous))) return inactivePlan(warning, 'unknown')
  }
  if (speech !== state.interruption) state = { ...state, interruption: speech }
  const agent = state.agents.find((a) => a.id === agentId)
  // The topic planner can rewrite the input. Opening context is never
  // eligible across an explicit change, even on a session's first utterance.
  const opening =
    agent?.topic?.enabled && session?.brief?.orderId && switchesTopic(text)
      ? { ...session, brief: { ...session.brief, orderId: undefined } }
      : session
  const plans = agent?.topic?.enabled
    ? scopedTurn(agent.topic, state, text, session, (input, context, transferOnly) =>
        planUnscoped(
          state,
          agent,
          input,
          context,
          undefined,
          transferOnly,
          input === text ? choice : undefined,
          classification,
          route,
          opening,
        ),
      )
    : planUnscoped(state, agent, text, session, search, false, choice, classification, route)
  if (
    signals?.other &&
    plans.some(
      (p) =>
        p.calls.some((c) => c.approval || isOrderWrite(c.id) || p.externalOrder?.id === c.id) ||
        p.model ||
        isOrderWrite(p.intent.type),
    )
  )
    return inactivePlan('请说明要取消的具体项目。尚未提交订单变更。', 'unknown')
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

// A fee or eligibility question qualifies the operation, even when
// punctuation separates the two. Only self-contained lookups may be
// extracted. Reuse the normal DSL and permissions for each such lookup.
function consultOrder(
  state: State,
  agent: Agent | undefined,
  text: string,
  kind: NonNullable<ReturnType<typeof consultationKind>> | { message: string },
  open: Intent[],
  route: typeof indexRoute,
  brief?: Session['brief'],
  readFee = feeContext,
  follow?: NonNullable<ReturnType<typeof feeFollowUp>>,
) {
  const plans: Plan[] = []
  // Both read paths require an explicit query. The separators and
  // whitespace stripped below are all non-word characters, so splitting
  // cannot create a new English keyword boundary.
  let source = text
  if (clauseBoundary.test(text) && queryTerms.test(text)) {
    const clauses = text
      .split(clauseBoundary)
      .map((part) => part.trim())
      .filter(Boolean)
    const subject: string[] = []
    for (const part of clauses) {
      if (
        clauses.length > 1 &&
        clauses.length <= 16 &&
        (typeof kind === 'object' ? consentRead(part) : queryTerms.test(part) && !consultationKind(part))
      ) {
        const reads = hypotheses(state, part)
        const [read] = reads
        if (
          reads.length === 1 &&
          read.status === 'recognized' &&
          (!read.inquiryFor ||
            (typeof kind === 'string' &&
              kind === 'fee' &&
              clauses.length === 2 &&
              clauses.some((q) => q !== part && consultationKind(q) === 'fee'))) &&
          read.entities.orderId &&
          (read.type === 'order.query' || read.type === 'logistics.query')
        ) {
          const plan = compile(state, agent, read, part, orderCondition(part), route, brief)
          plan.inputText = part
          if (read.inquiryFor) prepareInquiry(state, plan)
          if (
            plan.calls.some((c) => c.id !== 'order.query' && c.id !== 'logistics.query') ||
            plan.handoff !== undefined ||
            plan.model !== undefined
          )
            plans.push(halt(plan, '独立查询仅允许读取订单和物流'))
          else plans.push(plan)
          continue
        }
      }
      subject.push(part)
    }
    if (plans.length >= 8) return inactivePlan('本次请求超过八项，请分开描述。')
    if (plans.length) source = subject.join('，')
  }
  const rule = state.rules.find(
    (r) => r.enabled && r.type === 'knowledge.query' && r.capabilityId === 'knowledge.query',
  )
  if (typeof kind === 'object') {
    // A denial is not a second intent alongside a valid standalone read.
    if (!plans.length) plans.push(...inactivePlan(kind.message, 'unknown'))
  } else if (kind === 'confirm') {
    plans.push(...inactivePlan('本次未提交变更。确认后请说明要办理的操作和完整订单号。'))
  } else if (!rule) {
    const [plan] = inactivePlan('未启用知识咨询，本次未提交变更。')
    plan.intent.type = 'knowledge.query'
    plans.push(plan)
  } else {
    const intent: Intent = {
      id: randomUUID(),
      type: rule.type,
      ruleId: rule.id,
      capabilityId: rule.capabilityId,
      status: 'recognized',
      risk: rule.risk,
      confidence: 0.9,
      revision: 1,
      createdAt: Date.now(),
      entities: {},
    }
    const plan = compile(state, agent, intent, source, undefined, route, brief)
    if (source !== text) plan.inputText = source
    // A wildcard action, model or fixed success template cannot supply
    // a fee, an eligibility decision or a receipt.
    if (
      intent.status === 'matched' &&
      (!plan.calls.length ||
        plan.calls.some((c) => c.id !== 'knowledge.query') ||
        plan.handoff !== undefined ||
        plan.model !== undefined)
    ) {
      plans.push(halt(plan, '本次仅咨询办理条件，请通过知识查询核实。未提交变更。'))
    } else {
      if (plan.reply) plan.reply = '{{result}}'
      if (kind === 'fee' && !plans.length && intent.status === 'matched' && plan.calls.length === 1) {
        if (follow) {
          plan.inputText = follow.link.query
          intent.feeFollowUp = follow.link
          intent.feeFollowUpText = follow.text
        }
        const context = follow?.context ?? readFee(source, state.rules)
        if (context) intent.feeContext = context
      }
      plans.push(plan)
    }
  }
  return arrange(state, plans, open, text)
}

function planUnscoped(
  state: State,
  agent: Agent | undefined,
  text: string,
  session?: Session,
  search?: KnowledgeSearch,
  transferOnly = false,
  choice?: TurnCaseInfo['continuationChoice'],
  classification?: Classification,
  route = indexRoute,
  origin = session,
): Plan[] {
  const brief = origin?.brief
  const limit = classification
    ? classification.limit
    : feeClarificationCue(text) && orderLimit(text, state.rules)
  if (limit && limit.report && !transferOnly)
    return compileInquiry(state, agent, text, limit.report, route, brief)
  if (limit && !transferOnly)
    return consultOrder(state, agent, classification?.text ?? text, limit, [], route, brief)
  const analysis = analyzeInput(text, state.interruption, state.rules, classification)
  const {
    correcting,
    text: effectiveText,
    reference: { ids, slotOnly },
  } = analysis
  // A batch reference without explicit IDs ("把那两笔都退款", "剩下的都取消")
  // resolves its targets from orders already discussed in this session. Each
  // target is replanned independently and keeps its own approval.
  if (session && !ids.length && !correcting) {
    const batch = parseBatchReference(text)
    if (batch === 'ambiguous-operation') {
      return missingPlan('您想取消订单还是申请退款？请一起说明业务和完整订单号。')
    }
    if (batch) {
      const targets = resolveBatchOrders(session, batch)
      if (!targets) {
        return missingPlan(
          batch.scope === 'counted'
            ? '未能确认您说的' + String(batch.count ?? '') + '笔订单，请先查询或提供完整订单号。'
            : '未能确认需要办理的订单，请提供完整订单号。',
        )
      }
      const batchPlans: Plan[] = []
      const groupId = randomUUID()
      const sourceMessage = session.messages.findLast(
        (message) => message.role === 'user' && message.text === text,
      )
      for (const orderId of targets) {
        // Do not stack a second write on an unresolved application, even when
        // the newly requested operation differs from the original one.
        if (hasActiveBatchWrite(session, orderId))
          return missingPlan('订单 ' + orderId + ' 已有尚未结束的申请，请先逐笔确认保留或撤回。')
        const input = batchOrderInput(batch.operation, orderId)
        const part = planTurn(state, agent?.id ?? '', input, session, search, undefined, undefined, route)
        const [plan] = part
        const writes = plan.calls.filter(
          (call) => isOrderWrite(call.id) || plan.externalOrder?.id === call.id,
        )
        const plannedOperation =
          plan.externalOrder?.operation ?? (isOrderWrite(writes[0]?.id) ? writes[0].id : undefined)
        if (
          part.length !== 1 ||
          plan.intent.entities.orderId !== orderId ||
          plan.intent.status !== 'matched' ||
          writes.length !== 1 ||
          !writes[0].approval ||
          plannedOperation !== batch.operation ||
          plan.model !== undefined ||
          plan.handoff !== undefined
        ) {
          return missingPlan('部分订单无法办理，请逐笔提供完整订单号后再申请。')
        }
        // Keep the customer's actual ellipsis as the task's source text. The
        // synthetic clause is routing evidence, never something the customer
        // supposedly said. recordIntent later binds the same sourceMessageId.
        plan.intent.batchExpansion = {
          groupId,
          ...(sourceMessage && { sourceMessageId: sourceMessage.id }),
          sourceText: text,
          resolvedClause: input,
          orderId,
          operation: batch.operation,
        }
        plan.inputText = text
        plan.intent.rank = batchPlans.length + 1
        batchPlans.push(plan)
      }
      return batchPlans
    }
  }
  // Replan a fully supplied continuation under the current rule and policy.
  // Never borrow another request's pending slots for a disambiguation.
  const answering = !correcting && slotOnly && choice
  const followUp =
    answering &&
    choice.incompleteOrder &&
    state.rules.some((r) => r.enabled && r.id === choice.ruleId && r.type === choice.type)
      ? { type: choice.type, status: 'missing', entities: {} }
      : undefined
  const open = correcting || answering ? [] : openRequests(session)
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
  if (
    recent?.feeContext &&
    session &&
    !transferOnly &&
    !choice &&
    !classification?.attached &&
    !ids.length &&
    !classification?.switching
  ) {
    const follow = feeFollowUp(session, recent, text, state.rules, classification?.readFee)
    if (follow)
      return consultOrder(
        state,
        agent,
        follow.link.query,
        'fee',
        open,
        route,
        brief,
        classification?.readFee,
        follow,
      )
  }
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
  const resume = analysis.facts ? analysis.facts.resume : resumeKind(text)
  const continuing = resume === 'named'
  // Repeat only a single, immediately preceding read. The runtime and
  // evaluation have already appended this input, partial planning has not.
  let repeated: Intent['inquiryFor']
  if (
    session &&
    !choice &&
    recent?.inquiryFor &&
    repeatsInquiry(text, resume) &&
    recent.status === 'completed' &&
    recent.messageId &&
    !recent.topicClosed &&
    !session.ambiguousOrderFocus
  ) {
    const last = session.messages.at(-1)
    const before = session.messages.length - Number(last?.role === 'user' && last.text === text)
    if (
      previousInput(session, before)?.id === recent.messageId &&
      session.intents.filter((i) => i.messageId === recent.messageId).length === 1
    )
      repeated = recent.inquiryFor
  }
  const previous: Prior | undefined =
    followUp ??
    (competing.length
      ? shared
      : (target ??
        (session?.ambiguousOrderFocus ||
        continuing ||
        (recent?.status === 'missing' &&
          !correcting &&
          !slotOnly &&
          !addressOnly &&
          /查|看|物流|快递|进度|状态/.test(text))
          ? undefined
          : recent)))
  if (deferredOperation.test(effectiveText) && /退款|退货|撤单|取消|地址|改址/.test(effectiveText)) {
    const keep = effectiveText
      .split(/[,，。;；!?！？]/)
      .filter((c) => !deferredOperation.test(c))
      .join('，')
      .trim()
    if (keep && /物流|快递|包裹|查订单|订单状态/.test(keep) && !/退款|退货|撤单|取消|地址|改址/.test(keep)) {
      const reads = planUnscoped(
        state,
        agent,
        keep,
        session,
        search,
        transferOnly,
        undefined,
        undefined,
        route,
      )
      if (
        reads.every(
          (p) =>
            ['order.query', 'logistics.query'].includes(p.intent.type) &&
            p.calls.every((c) => ['order.query', 'logistics.query'].includes(c.id)) &&
            p.model === undefined &&
            p.handoff === undefined,
        )
      )
        return reads.map((p) => ({ ...p, inputText: keep }))
    }
    return inactivePlan('本轮未请求新操作，已有申请保持不变。', 'unknown')
  }
  const question = analysis.facts ? analysis.facts.consultation : consultationKind(effectiveText)
  const consultation = question && !acceptedFeeRequest(text, state.rules) ? question : undefined
  // Fee questions always enter the read-only consultation flow. Do not
  // create and discard order proposals when no transfer rule can match.
  // Keep the ordinary path for topic changes, corrections, handoff terms
  // and aliases, including custom vocabulary introduced during a replay.
  if (consultation === 'fee' && !transferOnly && !correcting && !rejectedTopic.test(effectiveText)) {
    const lower = effectiveText.toLowerCase()
    if (!state.rules.some((r) => r.enabled && r.type === 'human.transfer' && keywordScore(lower, r.keywords)))
      return consultOrder(
        state,
        agent,
        effectiveText,
        consultation,
        open,
        route,
        brief,
        classification?.readFee,
      )
  }
  const topic = analysis.facts?.topic ?? knowledgeTopic(effectiveText)
  const intents = rejectedTopic.test(effectiveText)
    ? hypotheses(state, topic, previous)
    : hypotheses(
        state,
        text,
        previous,
        analysis,
        repeated ?? followUpInquiry(state, session, effectiveText, ids, recent),
      )
  if (correcting && !effectiveText) {
    const intent = intents[0]
    return [{ intent, steps: ['本轮未请求新操作'], calls: [], waitMs: 0 }]
  }
  if (
    consultation &&
    /转(?:接)?人工|找客服|真人/.test(effectiveText) &&
    !intents.some((i) => i.type === 'human.transfer')
  ) {
    // A receipt question may already have collapsed the business matches
    // to a single lookup. Recover an explicit handoff from its own clause.
    const part = effectiveText.split(clauseBoundary).find((s) => /转(?:接)?人工|找客服|真人/.test(s))
    if (part) {
      const human = hypotheses(state, part).find((i) => i.type === 'human.transfer')
      if (human) intents.push(human)
    }
  }
  if ((transferOnly || (consultation && intents.some((i) => i.type === 'human.transfer'))) && agent) {
    const human = intents.find((i) => i.type === 'human.transfer' && i.capabilityId === 'human.transfer')
    if (!human) return []
    human.entities = {}
    delete human.disambiguation
    delete human.competing
    human.status = 'recognized'
    return arrange(
      state,
      [compile(state, { ...agent, flowId: undefined }, human, '转接人工客服', undefined, route, brief)],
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
  if (
    consultation &&
    // Preserve an already blocked service label for intent discovery.
    // Its configured capability alone does not make it an order request.
    !(consultation === 'eligibility' && !ids.length && intents.every((i) => i.status === 'blocked')) &&
    (intents.some((i) => i.inquiryFor || ruleOperation(i, state.rules)) ||
      consultation === 'fee' ||
      intents.every((i) => i.type === 'unknown'))
  ) {
    return consultOrder(
      state,
      agent,
      effectiveText,
      consultation,
      open,
      route,
      brief,
      classification?.readFee,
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
      const next = hypotheses(state, text, pending, analysis).find((i) => i.type === pending.type)
      if (next) intents.push(next)
    }
  }
  const informational =
    (analysis.facts?.informational ?? isPolicyQuestion(effectiveText, topic)) &&
    !(
      intents.some((i) => i.inquiryFor) &&
      /\b(?:already (?:asked for|requested|submitted)|i (?:requested|submitted|applied for))\b/i.test(
        effectiveText,
      )
    ) &&
    !unconditionalRequest(text) &&
    !acceptedFeeRequest(text, state.rules) &&
    intents.every(
      (i) =>
        /^(?:order\.|logistics\.|knowledge\.query$|unknown$)/.test(i.type) || ruleOperation(i, state.rules),
    )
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
    if (rule && !informational) lookup = resolveAnswer(search, effectiveText)
    if (rule && (informational || lookup?.hit || lookup?.evidenceReview)) {
      delete intents[0].inquiryFor
      delete intents[0].inquiryResult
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
  let actionText = effectiveText
  const clauses = clauseBoundary.test(effectiveText)
    ? effectiveText
        .split(clauseBoundary)
        .map((s) => s.trim())
        .filter(Boolean)
    : [effectiveText]
  let knowledgeText: string | undefined
  let businessText: string | undefined
  let scopedInputs: Map<string, string> | undefined
  if (
    clauses.length > 1 &&
    clauses.length <= 16 &&
    !correcting &&
    !rejectedTopic.test(text) &&
    !acceptedFeeRequest(text, state.rules)
  ) {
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
        businessText = work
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
  // logistics request cannot hide a genuine order-vs-delivery choosing.
  let choosing = false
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
    const choosings = new Map(sides.flat().map((i) => [i.type, i]))
    if (sides.length > 1 && choosings.size > 1) {
      choosing = true
      for (const [type, i] of choosings) if (!intents.some((item) => item.type === type)) intents.push(i)
    }
  }
  // A scoped read can carry its own order ID. Keep ambiguous or compound
  // writes in clarification, including multiple changes on separate orders.
  // A request for a different order cannot steer the DSL branch or
  // populate fields for the one order that was actually identified.
  if (
    ids.length === 1 &&
    analysis.another &&
    !(intents.every((i) => i.inquiryFor) && !unboundOtherOrder(withoutReceiptOrdinal(effectiveText), ids))
  ) {
    const owner = identifiedOrderClause(effectiveText, ids)
    const assigned = owner ? hypotheses(state, owner) : []
    for (const intent of intents) {
      if (!/^(?:order|logistics)\./.test(intent.type) && !ruleOperation(intent, state.rules)) continue
      const own = assigned.find((i) => i.type === intent.type && i.entities.orderId === ids[0])
      if (owner && own) {
        Object.assign(intent, own, { reason: own.reason })
        ;(scopedInputs ??= new Map()).set(intent.id, owner)
      } else {
        delete intent.entities.orderId
        intent.status = 'missing'
        intent.reason = '请提供另一笔订单的完整订单号。'
      }
    }
  }
  const independent =
    ids.length > 1 && !knowledgeText && !informational && independentOrderInputs(state, effectiveText, ids)
  if (independent && !alternativeReads) {
    intents.splice(0, intents.length, ...independent.map(({ intent }) => intent))
    scopedInputs = new Map(independent.map(({ intent, input }) => [intent.id, input]))
  } else if (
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
      scopedInputs = new Map(reads.map((intent, index) => [intent.id, clauses[index]]))
    }
  }
  if (intents.length === 1 && intents[0].inquiryFor && !knowledgeText && !correcting && !informational) {
    const reads = splitInquiryReads(effectiveText, ids, (part) => hypotheses(state, part))
    if (reads) {
      intents.splice(0, intents.length, ...reads.map(({ intent }) => intent))
      scopedInputs = new Map(reads.map(({ intent, input }) => [intent.id, input]))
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
  const writes = intents.filter(
    (i) => isWrite(i.type) || isWrite(i.capabilityId ?? '') || ruleOperation(i, state.rules),
  )
  const address = intents.some((i) => i.type === 'order.address' || i.capabilityId === 'order.address')
  if (choosing)
    clarify(
      intents,
      'choice',
      writes.length > 1
        ? '检测到多个变更请求，请先确认需要办理哪一项。'
        : '请明确选择一项业务，或说明是否需要分别办理。',
    )
  else if (intents.some((i) => i.disambiguation?.reason === 'collision'))
    clarify(intents, 'collision', '同一说法对应多项业务，请具体说明想办理哪一项。')
  else if (writes.length > 1) clarify(intents, 'competing', '检测到多个变更请求，请先确认需要办理哪一项。')
  else if (address && ambiguousAddress(actionText, addressOnly)) {
    for (const i of intents) delete i.entities.address
    clarify(intents, 'slots', '请明确提供一个新的收货地址。')
  } else if (ids.length > 1 && !scopedInputs && intents.some((i) => i.status === 'missing'))
    clarify(intents, 'slots', '检测到多个订单号，请每次指定一个订单号。')
  else if (
    (slotOnly || (addressOnly && !alternate)) &&
    open.some((i) => i.competing && intents.some((intent) => intent.type === i.type))
  )
    clarify(intents, 'competing', '请明确需要办理的变更业务。')
  // Splitting a query from a change must never drop a prerequisite.
  if (writes.length && withholdsChange(text)) {
    for (const intent of writes) {
      intent.status = 'blocked'
      intent.reason = '您暂不要求办理，本次未提交变更。'
    }
  } else if (writes.length === 1 && ruleOperation(writes[0], state.rules)) {
    const { condition } = analysis
    if (condition === 'unsupported') {
      writes[0].status = 'blocked'
      writes[0].reason = unsupportedCondition
    } else if (condition) writes[0].entities.shipping_status = condition
  }
  const denied = correcting ? refusedOrders(text, analysis.parts) : undefined
  // Sibling intents walk the same topology but choose their own branches.
  // Limit reuse to this synchronous pass. A knowledge callback can edit
  // the flow in place, and replay supplies its own invalidating resolver.
  if (agent?.flowId && intents.length > 1 && route === indexRoute) {
    let graph: ReturnType<typeof indexRoute> | undefined
    route = (flow) => (graph?.flow === flow ? graph : (graph = indexRoute(flow)))
    if (search) {
      const read = search
      search = (...args) => {
        graph = undefined
        return read(...args)
      }
    }
  }
  const plans = intents.map((intent) => {
    const operation = ruleOperation(intent, state.rules)
    // A caller may answer a slot by repeating the verb along with the
    // number. Use the same open request as arrange() will link via resumesId.
    // The DSL must see the inherited condition before choosing its branch.
    if (open.length && operation && !intent.entities.shipping_status) {
      const owner = open.find(
        (i) =>
          i.type === intent.type &&
          (!i.ruleId || i.ruleId === intent.ruleId) &&
          (!i.entities.orderId || !intent.entities.orderId || i.entities.orderId === intent.entities.orderId),
      )
      if (
        owner?.entities.shipping_status &&
        (owner.capabilityId === intent.capabilityId || isOrderWrite(intent.type))
      )
        intent.entities.shipping_status = owner.entities.shipping_status
    }
    // A blocked request has no open slot. Repeating its verb and adding
    // a number still cannot waive an unverifiable condition. Scope this
    // guard to the same rule and order, including custom connectors.
    let inheritedCondition = false
    if (session && intent.ruleId && !intent.entities.shipping_status && intent.status !== 'blocked') {
      const prior = session.intents.findLast(
        (i) =>
          i.ruleId === intent.ruleId &&
          i.type === intent.type &&
          !i.contextClosed &&
          i.status !== 'provisional' &&
          (!i.entities.orderId || !intent.entities.orderId || i.entities.orderId === intent.entities.orderId),
      )
      if (
        prior?.status === 'blocked' &&
        prior.reason &&
        [unsupportedCondition, externalCondition, conditionChanged].includes(prior.reason) &&
        !unconditionalRequest(text)
      ) {
        intent.status = 'blocked'
        intent.reason = prior.reason
      }
      // Omitting the predicate can otherwise choose a different DSL path
      // (e.g. direct refund instead of lookup then refund). Resolve it
      // before comparing the first capabilities of the two plans.
      if (
        prior?.entities.shipping_status &&
        prior.entities.orderId &&
        prior.entities.orderId === intent.entities.orderId &&
        prior.entities.address === intent.entities.address &&
        ['waiting_approval', 'executing', 'failed', 'completed', 'uncertain', 'partial'].includes(
          prior.status,
        ) &&
        operation
      ) {
        intent.entities.shipping_status = prior.entities.shipping_status
        inheritedCondition = true
      }
      if (correcting && previous?.type === intent.type && previous.entities.shipping_status && operation)
        intent.entities.shipping_status = previous.entities.shipping_status
    }
    // A reference to an earlier application is not permission to
    // create an unconditional write in a fresh or different session.
    if (intent.status !== 'blocked' && operation) {
      // An intervening lookup can point to a different order than the
      // last application. Resolve that conflict before opening a write.
      if (
        !ids.length &&
        intent.entities.orderId &&
        /(?:刚才(?:的)?|之前(?:的)?)?那(?:一)?(?:笔|单|个)|\b(?:it|that one|that order|the same one|the same order)\b/i.test(
          text,
        )
      ) {
        const earlier = session?.intents.findLast(
          (i) =>
            i.type === intent.type &&
            i.ruleId === intent.ruleId &&
            !i.topicClosed &&
            !i.contextClosed &&
            i.entities.orderId &&
            !['blocked', 'provisional'].includes(i.status),
        )
        if (earlier && earlier.entities.orderId !== intent.entities.orderId) {
          delete intent.entities.orderId
          intent.status = 'missing'
          intent.reason = '刚才查询和申请涉及不同订单，请提供要办理的完整订单号。'
        }
      }
      const priorCondition =
        /按(?:照)?(?:刚才|原来?|之前|先前|上次)(?:说的|的)?(?:发货)?条件|(?:same|previous|original) conditions?/i.test(
          text,
        )
      if (priorCondition || continuing) {
        const precise = priorCondition || /刚才|之前|先前|原来|上次|previous|earlier/i.test(text)
        const prior = session?.intents.findLast(
          (i) =>
            i.ruleId === intent.ruleId &&
            i.type === intent.type &&
            !i.contextClosed &&
            !i.topicClosed &&
            !['blocked', 'provisional', 'unknown'].includes(i.status) &&
            (!precise || !intent.entities.orderId || i.entities.orderId === intent.entities.orderId),
        )
        if (
          !prior ||
          (priorCondition &&
            (!prior.entities.shipping_status ||
              prior.entities.shipping_status !== intent.entities.shipping_status))
        ) {
          intent.status = 'blocked'
          intent.reason = missingPriorRequest
        }
      }
    }
    const inputText =
      scopedInputs?.get(intent.id) ||
      (intent.type === 'knowledge.query' ? knowledgeText : businessText) ||
      (correcting && effectiveText !== text ? effectiveText : undefined)
    if (intent.status === 'blocked') {
      intent.reason ??= '未启用知识咨询'
      return { intent, steps: [intent.reason], calls: [], waitMs: 0 }
    }
    const source = inputText || text
    if (intent.inquiryFor && !ids.length && !analysis.reference.ambiguous)
      selectInquiryOrder(state, session, intent, source)
    const plan = compile(
      state,
      agent,
      intent,
      source,
      source === effectiveText ? analysis.condition : orderCondition(source),
      route,
      brief,
    )
    if (
      denied?.size &&
      plan.calls.some(({ id }) => {
        const targets = denied.get(id)
        return targets && (!targets.size || !intent.entities.orderId || targets.has(intent.entities.orderId))
      })
    ) {
      return halt(plan, '本轮已明确拒绝该操作')
    }
    if (
      brief?.orderId &&
      !intent.inquiryFor &&
      !correcting &&
      !ids.length &&
      intent.missingSlot === 'orderId'
    ) {
      const read = openingRead(state, origin, intent, text, (next) =>
        compile(state, agent, next, text, undefined, route, brief),
      )
      if (read) return read
    }
    if (
      ids.length > 1 &&
      plan.calls.some(
        (c) =>
          !['order.query', 'logistics.query', 'knowledge.query'].includes(c.id) &&
          !(independent && (isOrderWrite(c.id) || c.id === plan.externalOrder?.id)),
      )
    ) {
      clarify([intent], 'slots', '检测到多个订单号，请每次指定一个订单号。')
      return { intent, steps: [...plan.steps, intent.reason!], calls: [], waitMs: 0 }
    }
    if (inheritedCondition) plan.inheritedCondition = true
    if (inputText) plan.inputText = inputText
    if (
      ((intent.type === 'knowledge.query' && knowledgeText) || (informational && !knowledgeText)) &&
      plan.calls.some((call) => call.id !== 'knowledge.query')
    ) {
      return halt(plan, '政策咨询仅允许读取知识')
    }
    if (intent.inquiryFor) prepareInquiry(state, plan)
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
  return arrange(state, plans, open, effectiveText)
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
  return previewPlans(planTurn(state, agentId, text, undefined, search))
}

export function previewPlans(plans: Plan[]) {
  const traces: FlowTrace[] = plans.map(
    ({
      intent,
      nodeIds = [],
      edgeIds = [],
      conditions = [],
      steps,
      calls,
      waitMs,
      replyPolicy,
      replyNodeId,
    }) => ({
      intentId: intent.id,
      ...(replyPolicy && { replyPolicy, replyNodeId }),
      nodeIds,
      edgeIds,
      conditions,
      steps,
      calls,
      waitMs,
    }),
  )
  const { intent, nodeIds } = plans[0]
  return {
    intent,
    intents: plans.map((p) => p.intent),
    nodeIds,
    steps: plans.flatMap((p) => p.steps),
    traces,
  }
}
