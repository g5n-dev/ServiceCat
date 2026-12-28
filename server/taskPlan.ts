import { inScope } from './brief.ts'
import { batchOrderInput } from './batchReference.ts'
import { boundWithdrawalRead } from './mixedWithdrawal.ts'
import { withdrawnAfter } from './feeAuthorization.ts'
import { previousInput } from './turnResume.ts'
import { feeDecisions, unresolvedAcceptance, feeSignals, skipsPreviousFee } from './feeDecision.ts'
import { approvedQuote, quoteForRequest, staleQuote } from './feeQuote.ts'
import type { KnowledgeSearch } from './knowledgeQuery.ts'
import { feeBlock } from './feeRestriction.ts'
import { lookupHistory } from '../lookupHistory.ts'
import { renewedRequest } from './consentWords.ts'
import { feeClarificationCue, orderLimit } from './orderConsent.ts'
import {
  orderCondition,
  unconditionalRequest,
  conditionError,
  conditionChanged,
  orderMutation,
  checkShipment,
} from './orderCondition.ts'
import { boundOperation, orderBindingError } from './orderConnector.ts'
import { deferredOperation, receiptBoundary } from './inquiryScope.ts'
import { ordinalWithdrawal } from './ordinalWithdrawal.ts'
import { ruleOperation } from './orderInquiry.ts'
import { processingControl, withholdsChange } from './submissionScope.ts'
import { requestLinks } from '../requestHistory.ts'
import { acceptedFeeRequest, consultationKind, confirmsFee } from './orderConsultation.ts'
import { isPolicyQuestion } from './knowledgeQuery.ts'
import { isOrderWrite, orderWriteError } from './orderWritePolicy.ts'
import { createHash } from 'node:crypto'
import type { Capability, Intent, Session, State, Task } from '../shared.ts'
import {
  effectivePolicy,
  extractAddress,
  independentOrderInputs,
  planTurn,
  orderNumbers,
  revisedText,
  unconfirmedDemoOrder,
} from './intent.ts'
import { isWrite } from '../capabilityRules.ts'
import { keywordScore } from '../intentTerms.ts'
import { interruptionFor } from '../speech.ts'
import {
  answersOrderSlot,
  explicitQuery,
  identifiedOrderClause,
  orderReference,
  orderStatusQuestion,
  unboundOtherOrder,
} from './orderReference.ts'
import { declinesOrderReply, fragmentQuestion, negativeFragment, refusedOrders } from './refusal.ts'
import { fragmentPredecessor, splitNegative, turnContext } from './turnResume.ts'
import { topicTaskAllowed } from './topic.ts'
import { ToolError } from './tools.ts'

// An operator approves a specific plan. Changes to the rule, selected flow or
// endpoint between validation and dispatch require a fresh plan and approval.
export function digest(state: State, session: Session, intent: Intent, cap: Capability) {
  const agent = state.agents.find((a) => a.id === session.agentId)
  const rule = state.rules.find((r) => r.id === intent.ruleId)
  const flow = state.flows.find((f) => f.id === agent?.flowId)
  // Retain the digest of unbound jobs across upgrades. Bound jobs require
  // fresh approval after a connection or its credentials have changed.
  const config: unknown[] = [cap, rule, flow]
  if (intent.feeQuote) config.push(intent.feeQuote)
  if (intent.feeDecision)
    config.push(intent.entities.orderId, session.messages.find((m) => m.id === intent.messageId)?.text)
  if (cap.connectionId) config.push(state.connections?.find((c) => c.id === cap.connectionId))
  return createHash('sha256').update(JSON.stringify(config)).digest('hex')
}

// Older ASR markers could leave a missing slot open after the customer
// declined it. Check only the interval from this exact request to its slot
// answer. A later, explicitly restated operation is a separate authorization.
function declinedOrigin(session: Session, intent: Intent, at: number) {
  if (!intent.resumesId || at < 1 || !orderReference(session.messages[at].text).slotOnly) return false
  const origin = session.intents.findLast((i) => i.id === intent.resumesId)
  if (!origin?.messageId || origin.type !== intent.type || origin.entities.orderId) return false
  const start = session.messages.findIndex((m) => m.role === 'user' && m.id === origin.messageId)
  if (start < 0 || start >= at) return false
  if (session.messages[at].caseInfo?.aiResumed) return true
  // Older journals lack the slot-closure flag. Reconstruct only the
  // intervening receipt boundaries, without replaying a changed DSL.
  const inquiries = new Set<string>()
  const counts = new Map<string, number>()
  for (const item of session.intents) {
    if (!item.messageId) continue
    if (item.inquiryFor) inquiries.add(item.messageId)
    counts.set(item.messageId, (counts.get(item.messageId) ?? 0) + 1)
  }
  let previous = session.messages[start]
  for (let i = start + 1; i < at; i++) {
    const m = session.messages[i]
    if (m.role !== 'user' || m.phoneControl || m.caseInfo?.backchannel || m.caseInfo?.playbackPause) continue
    if (m.caseInfo?.humanOnly || m.caseInfo?.aiResumed || m.caseInfo?.orderClarification?.kind === 'repeat')
      return true
    if (feeSignals(m.text)?.withdrawal) return true
    if (inquiries.has(m.id) && receiptBoundary(m.text, counts.get(m.id)!)) return true
    const split = splitNegative(session.channel, previous.text, m.text)
    if (split || declinesOrderReply(m.text)) {
      const focus = previous.caseInfo?.continuedFrom ?? previous.id
      const selected = previous.caseInfo?.continuedIntentIds
      if (focus === origin.messageId && (!selected || selected.includes(origin.id))) return true
      // A different outstanding question can own the refusal. Without
      // such a focus a bare negative retires implicit order completion.
      if (
        (split || negativeFragment(m.text)) &&
        !session.intents.some(
          (other) =>
            other.messageId === focus &&
            (!selected || selected.includes(other.id)) &&
            (/^(?:order|logistics)\./.test(other.type) || isOrderWrite(other.capabilityId)) &&
            (other.status === 'missing' || other.status === 'cancelled') &&
            (!other.entities.orderId || other.type === 'order.address'),
        )
      )
        return true
    }
    previous = m
  }
  return false
}

export const withdrawnApplication = '顾客已撤回退款申请，未执行变更。请核实后重新提交申请。'
export const unverifiedAuthorization =
  '无法核实费用授权的撤回顺序，未执行变更。请核实并重新确认费用后提交申请。'
export const withdrawnAuthorization = '该申请的费用授权已撤回，未执行变更。请重新确认费用并提交申请。'

// The shared preflight has no access to the scheduler, vault or transport.
export function inspectPlan(
  state: State,
  session: Session | undefined,
  intent: Intent | undefined,
  job: Task,
  search?: KnowledgeSearch,
) {
  const agent = state.agents.find((a) => a.id === session?.agentId)
  const cap = state.capabilities.find((c) => c.id === job.capabilityId)
  if (
    !session ||
    !!job.sandbox !== !!session.simulation?.sandbox ||
    !intent ||
    !inScope(session.brief, intent, cap?.id) ||
    !agent?.enabled ||
    !cap?.enabled ||
    !agent.capabilityIds.includes(cap.id) ||
    !topicTaskAllowed(state, agent, intent, cap.id) ||
    job.agentId !== agent.id ||
    digest(state, session, intent, cap) !== job.fingerprint
  ) {
    return '能力配置或授权已变更，请重新发起请求。'
  }
  if (
    job.capabilityId === 'knowledge.query' &&
    !job.sandbox &&
    !session.demo &&
    (intent.feeFollowUp || intent.feeFollowUpText)
  ) {
    const proof = intent.messageId && lookupHistory(session, state.tasks, job).get(intent.messageId)
    if (!proof || !proof.context || proof.task !== job)
      return '追问所依赖的原始问题已失效，请重新说明业务和费用条件。'
  }
  const mismatch = orderWriteError(state, intent, cap.id)
  if (mismatch) return mismatch
  const external = boundOperation(state, cap, intent)
  if (job.orderOperation && job.orderOperation !== external) return '订单操作与识别意图不一致，已阻止执行。'
  if (external) {
    const error = orderBindingError(state, cap, intent, external)
    if (error) return error
    if (
      !intent.entities.orderId ||
      job.input.orderId !== intent.entities.orderId ||
      job.input.intent !== intent.type
    )
      return '订单号与原请求不一致，请核实后重新发起请求。'
  }
  // Domain rules and the same-operation execution guard below remain in force.
  if (
    external &&
    state.tasks.some(
      (other) =>
        other.id !== job.id &&
        other.sessionId === job.sessionId &&
        !!other.sandbox === !!job.sandbox &&
        other.input.orderId === job.input.orderId &&
        other.orderOperation === external &&
        (['running', 'verifying', 'uncertain'].includes(other.status) ||
          (other.status === 'completed' &&
            (external !== 'order.address' || other.updatedAt > job.createdAt))),
    )
  )
    return '该订单已有相同操作正在处理、已完成或待核实，请先核对原任务。'
  const rawTurn =
    intent.feeDecision && session.messages.find((m) => m.role === 'user' && m.id === intent.messageId)
  const decision =
    rawTurn &&
    feeDecisions(rawTurn.text, state.rules)?.requests.find((p) => p.orderId === intent.entities.orderId)
  if (intent.feeDecision && (!decision || decision.input !== job.input.text || !intent.feeQuote))
    return staleQuote
  let quote: ReturnType<typeof approvedQuote>
  if (orderMutation(intent, cap)) {
    if (intent.entities.shipping_status !== job.input.shipping_status) return conditionChanged
    const speech = interruptionFor(state.interruption, session.phone)
    const effective = (value: string) => revisedText(value, speech, state.rules)
    const input = typeof job.input.text === 'string' ? effective(job.input.text) : ''
    const inputCondition = orderCondition(input)
    const problem = conditionError(intent, cap, inputCondition)
    if (problem) return problem
    // Use the same ordered, unique user references as the approval UI.
    // Mutable server journals must never reuse an earlier snapshot index.
    const order = isOrderWrite(cap.id) || isOrderWrite(intent.type) || !!job.input.orderId
    const expansion = intent.batchExpansion
    if (expansion) {
      const source = session.messages.find(
        (message) =>
          message.role === 'user' &&
          message.id === expansion.sourceMessageId &&
          message.id === intent.messageId,
      )
      // The distributed pronoun carries one write operation. The expansion's
      // recorded operation must match the capability/connector bound to this
      // task, otherwise the audit clause and the executed mutation diverge.
      const plannedOperation = external ?? (isOrderWrite(cap.id) ? cap.id : undefined)
      if (
        !source ||
        expansion.sourceMessageId !== intent.messageId ||
        source.text !== expansion.sourceText ||
        job.input.text !== expansion.sourceText ||
        job.input.resolvedClause !== expansion.resolvedClause ||
        expansion.orderId !== job.input.orderId ||
        expansion.operation !== plannedOperation ||
        expansion.groupId !== job.input.batchGroupId ||
        expansion.resolvedClause !== batchOrderInput(expansion.operation, expansion.orderId)
      )
        return '批量展开与原话血缘不一致，未执行变更。请重新发起请求。'
    }
    const links = requestLinks(session, intent)
    if (
      order &&
      (!links?.length ||
        job.intentId !== intent.id ||
        job.sessionId !== session.id ||
        (job.input.intent && job.input.intent !== intent.type))
    )
      return '原请求关联无效，未执行变更。请核实后重新发起请求。'
    if (order && links?.length) {
      const op = external ?? (isOrderWrite(cap.id) ? cap.id : undefined)
      const anchor = links.at(-1)!.message
      if (op) {
        // A task created before quote links were recorded must not
        // silently gain permission by lacking its original reference.
        if (
          !intent.feeQuote &&
          quoteForRequest(
            state,
            session,
            session.messages.indexOf(anchor),
            op,
            intent.entities.orderId,
            anchor.text,
            search,
          )
        )
          return staleQuote
        const at = session.messages.indexOf(anchor)
        const issue = withdrawnAfter(
          state,
          session,
          intent,
          at,
          op,
          !!intent.feeQuote || confirmsFee(anchor.text, state.rules),
        )
        if (issue === 'application') return withdrawnApplication
        if (issue === 'withdrawn') return withdrawnAuthorization
        if (issue === 'unverified') return unverifiedAuthorization
        const why = feeBlock(
          session,
          at - 1,
          op,
          intent.entities.orderId,
          decision ? decision.input : anchor.text,
          state.rules,
        )
        if (why) return why
      }
    }
    if (intent.feeQuote) {
      quote = approvedQuote(state, session, intent, job, search)
      if (!quote) return staleQuote
    }
    const rule = state.rules.find((r) => r.id === intent.ruleId)
    let constrained = false
    for (let n = (links?.length ?? 0) - 1; links && n >= 0; n--) {
      const { message, intent: link } = links[n]
      const original = decision && message.id === intent.messageId ? decision.input : message.text
      const text = original === job.input.text ? input : effective(original)
      // An older slot may have been opened by a policy question or have
      // lost its original order. A later number alone cannot authorize it.
      if (order) {
        if (
          !text ||
          (n === 0 && links.length > 1 && rule && !keywordScore(text.toLowerCase(), rule.keywords))
        )
          return '原请求未确认该变更，请核实后重新发起变更。'
        if (text !== input) {
          const ids = orderReference(text).ids
          if (ids.length && !ids.includes(String(job.input.orderId)))
            return '订单号与原请求不一致，请核实后重新发起请求。'
        }
        if (
          original.includes('问') &&
          skipsPreviousFee(session, original, previousInput(session, session.messages.indexOf(message)))
        )
          return '原请求未明确接受费用，未执行变更。请先确认费用再重新提交申请。'
        const signals = feeSignals(original)
        if (signals?.withdrawal || signals?.other)
          return intent.feeQuote ? staleQuote : '原请求未确认该变更，未执行变更。请核实后重新发起请求。'
        if (signals?.acceptance && unresolvedAcceptance(original, state.rules)) return staleQuote
        if (feeClarificationCue(original) && orderLimit(original, state.rules))
          return '原请求未授权订单变更，请核实后重新发起。'
        if (
          (consultationKind(text) && !acceptedFeeRequest(text, state.rules)) ||
          (text !== original && consultationKind(original) && !acceptedFeeRequest(original, state.rules))
        )
          return '原请求是咨询或等待确认，未授权订单变更。请核实后重新发起。'
        if (deferredOperation.test(text)) return '原请求已搁置，请确认后重新发起变更。'
        if (
          orderStatusQuestion(text, rule) ||
          (isPolicyQuestion(text) && !unconditionalRequest(text) && !acceptedFeeRequest(text, state.rules))
        ) {
          // The original message may also contain a separate valid action.
          // Only the planner's own isolated clause can establish that fact.
          if (
            text === input ||
            !planTurn(state, agent.id, message.text).some(
              (p) =>
                p.inputText === job.input.text &&
                p.intent.ruleId === intent.ruleId &&
                p.intent.entities.orderId === job.input.orderId &&
                p.calls.some((c) => c.id === cap.id),
            )
          )
            return '原请求是查询，请核实后重新发起变更。'
        }
      }
      if (constrained) continue
      if (cap.id === 'order.address' || external === 'order.address') {
        const address = extractAddress(text)
        if (job.input.address !== intent.entities.address || (address && address !== job.input.address))
          return '收货地址与原请求不一致，未执行变更。请核实后重新发起请求。'
      }
      if (link.entities.shipping_status && link.entities.shipping_status !== job.input.shipping_status)
        return conditionChanged
      const required = text === input ? inputCondition : orderCondition(text)
      if (text !== input) {
        const error = conditionError(intent, cap, required)
        if (error) return error
      }
      constrained = !!required
    }
  }
  if (
    (isOrderWrite(cap.id) || external) &&
    state.tasks.some(
      (other) =>
        other.id !== job.id &&
        (job.dependsOn || other.dependsOn) &&
        other.intentId === job.intentId &&
        other.sessionId === job.sessionId &&
        (other.capabilityId === cap.id || !!other.orderOperation || isOrderWrite(other.capabilityId)) &&
        other.input.orderId === job.input.orderId,
    )
  )
    return '流程重复请求同一订单变更，已阻止执行。'
  // Older approvals may predate split order recognition and may have
  // inherited the wrong order or write action. Do not retarget them.
  if (
    job.input.orderId &&
    typeof job.input.text === 'string' &&
    (external || /^(?:order|logistics)\./.test(cap.id) || /^(?:order|logistics)\./.test(intent.type))
  ) {
    const speech = interruptionFor(state.interruption, session.phone)
    // A question about the original application's status intentionally
    // has no positive action clause. Keep the full question only on a
    // journal read. Every mutation still needs a real affirmative request.
    const journalRead =
      cap.kind === 'builtin' &&
      cap.id === 'order.query' &&
      intent.type === 'order.query' &&
      !!intent.inquiryFor &&
      job.input.intent === intent.type
    const implicitInquiry = journalRead && processingControl(job.input.text) === 'status'
    const source = implicitInquiry ? job.input.text.trim() : revisedText(job.input.text, speech, state.rules)
    const reference = orderReference(source)
    const mutation = external ?? cap.id
    if (job.approval || isWrite(mutation) || isWrite(intent.type)) {
      // A job may store only "取消订单", a slot value, or the positive
      // subclause. Recheck the actual anchor and the preceding business
      // input, never subsequent conversation or a reply from the model.
      const at = session.messages.findLastIndex((m) => m.role === 'user' && m.id === intent.messageId)
      const original = decision ? decision.input : (session.messages[at]?.text ?? job.input.text)
      // A withdrawal in the adjacent clause does not veto a separately
      // approved journal lookup. Its scope and grants are checked again
      // against the entire recorded turn by the scheduler.
      const raw =
        journalRead && job.inquiryScope && at >= 0 && boundWithdrawalRead(original, job.input.text, intent)
          ? job.input.text
          : original
      if (isOrderWrite(mutation)) {
        if (withholdsChange(raw)) return '原申请已明确要求暂不办理，本次未执行变更。'
        // Recheck sibling proposals on saved approvals. Even a changed
        // rule or a cancelled sibling cannot select an action for the user.
        if (
          intent.competing ||
          (intent.messageId &&
            session.intents.some(
              (other) =>
                other !== intent &&
                other.messageId === intent.messageId &&
                (!intent.batchExpansion || other.batchExpansion?.groupId !== intent.batchExpansion.groupId) &&
                !other.inquiryFor &&
                !(decision && other.feeDecision && other.entities.orderId !== intent.entities.orderId) &&
                (other.orderAttempt || other.competing || ruleOperation(other, state.rules)),
            ))
        )
          return '原话包含多项变更，请明确选择后重新发起请求。'
      }
      if (isOrderWrite(mutation) && ordinalWithdrawal(raw) !== undefined)
        return '原话指向既有申请，本次不能发起新的变更。'
      const prior = session.messages[at]?.caseInfo?.aiResumed ? undefined : fragmentPredecessor(session, at)
      const effective = raw === job.input.text ? source : revisedText(raw, speech, state.rules)
      const anchor = effective === source ? reference : orderReference(effective)
      if (
        isOrderWrite(mutation) &&
        !intent.batchExpansion &&
        at > 0 &&
        !anchor.ids.length &&
        !intent.entities.order_time
      ) {
        // A shortened legacy task may have borrowed whichever order
        // happened to be ranked last. Never consider subsequent turns.
        const messages = session.messages.slice(0, at)
        const priorIds = new Set(messages.filter((m) => m.role === 'user').map((m) => m.id))
        const intents = session.intents.filter((i) => i.messageId && priorIds.has(i.messageId))
        if (turnContext({ ...session, messages, intents }).planning.ambiguousOrderFocus)
          return '上文涉及多笔订单，请明确单号后重新发起变更。'
      }
      const rule = state.rules.find((r) => r.id === intent.ruleId)
      const multiple = isOrderWrite(mutation) && anchor.ids.length > 1
      if (
        multiple &&
        !independentOrderInputs(state, effective, anchor.ids)?.some(
          ({ input, intent: owner }) =>
            input === source &&
            owner.ruleId === intent.ruleId &&
            owner.type === intent.type &&
            owner.entities.orderId === job.input.orderId &&
            (owner.capabilityId === cap.id ||
              (external && owner.type === external && owner.capabilityId === intent.capabilityId)),
        )
      )
        return '无法确定该变更对应的订单，请核实后重新发起请求。'
      if (
        isOrderWrite(mutation) &&
        (orderStatusQuestion(source, rule) ||
          (!multiple && source !== effective && orderStatusQuestion(effective, rule)))
      )
        return '原请求是查询，请核实后重新发起变更。'
      if (
        (isWrite(mutation) || isWrite(intent.type)) &&
        (unboundOtherOrder(source, reference.ids) ||
          (!multiple &&
            unboundOtherOrder(effective, anchor.ids) &&
            identifiedOrderClause(effective, anchor.ids) !== source))
      )
        return '另一笔订单缺少明确单号，请核实后重新发起变更。'
      if (
        mutation === 'order.cancel' ||
        mutation === 'order.refund' ||
        intent.type === 'order.cancel' ||
        intent.type === 'order.refund'
      ) {
        const unconfirmed = (text: string, slotOnly: boolean) =>
          (explicitQuery.test(text) ||
            (intent.resumesId && !answersOrderSlot(text, slotOnly, speech.corrections))) &&
          (!rule || !keywordScore(text.toLowerCase(), rule.keywords))
        if (
          unconfirmed(source, reference.slotOnly) ||
          (effective !== source && unconfirmed(effective, anchor.slotOnly))
        )
          return '原请求未确认该变更，请核实后重新发起变更。'
      }
      const denied = effective !== raw.trim() && !renewedRequest(raw) ? refusedOrders(raw) : undefined
      if (
        !source ||
        !effective ||
        (implicitInquiry
          ? session.messages[at]?.text !== job.input.text
          : declinesOrderReply(raw) || declinesOrderReply(job.input.text)) ||
        declinedOrigin(session, intent, at) ||
        fragmentQuestion(session.channel, prior, raw, state.rules) ||
        [mutation, intent.type].some((operation) => {
          const targets = denied?.get(operation)
          return targets && (!targets.size || targets.has(String(job.input.orderId)))
        })
      )
        return '原请求包含拒绝或未确认的语音片段，请核实后重新发起变更。'
    }
    const { ids, ambiguous } = reference
    if (
      ambiguous ||
      job.input.orderId !== intent.entities.orderId ||
      (ids.length && !ids.includes(String(job.input.orderId)))
    )
      return '订单号与原请求不一致，请核实后重新发起请求。'
  }
  // Older queued or approved jobs can contain a fixture order from the
  // previous planner. Validate against the original customer message.
  if (cap.kind !== 'builtin' && unconfirmedDemoOrder(intent, job.input.orderId)) {
    const input = session.messages.findLast((m) => m.role === 'user' && m.id === intent.messageId)
    if (
      !input ||
      !orderNumbers(revisedText(input.text, state.interruption, state.rules)).includes(
        String(job.input.orderId),
      )
    ) {
      return '请提供订单号后重新发起请求。'
    }
  }
  const policy = effectivePolicy(state, agent.id, session.brief)
  if (intent.confidence < policy.minConfidence) {
    return '最新策略已提高意图阈值，请重新发起请求。'
  }

  return { session, cap, policy, external, ...(quote && { quote }) }
}

// The caller supplies the order book. Exploration passes a private copy of a single order.
export function orderAction(orders: State['orders'], job: Pick<Task, 'capabilityId' | 'input'>) {
  const id = job.capabilityId
  const order = orders?.find((x) => x.id === job.input.orderId)
  if (!order) throw new ToolError('未找到订单 ' + job.input.orderId + '，请核对订单号。')
  const prefix = '订单 ' + order.id + ' '
  const details = () => ({ orderId: order.id, status: order.status, address: order.address })
  if (id === 'order.query' || id === 'logistics.query')
    return {
      ...details(),
      ...(order.status === '已发货' && {
        carrier: '顺丰速运',
        tracking: 'SF1438270965210',
        location: '杭州转运中心',
        eta: '预计明天送达',
      }),
      ...(id === 'logistics.query' && order.status === '已发货' && { status: '运输中' }),
      message:
        prefix +
        '当前状态为「' +
        order.status +
        '」。' +
        (order.status === '已发货'
          ? id === 'logistics.query'
            ? '包裹已到达杭州转运中心，预计明天送达。'
            : '包裹正在运输途中。'
          : ''),
    }
  if (!checkShipment(job.input.shipping_status, order.status))
    throw new ToolError('订单当前状态不满足发货条件，未执行条件操作。')
  if (id === 'order.cancel') {
    if (order.status !== '未发货') throw new ToolError('订单已发货或已关闭，无法取消。')
    order.status = '已取消'
    return { ...details(), message: prefix + '已取消。' }
  }
  if (id === 'order.address') {
    if (order.status !== '未发货' || !job.input.address) throw new ToolError('地址为空或订单已无法修改。')
    order.address = String(job.input.address)
    return { ...details(), message: prefix + '的收货地址已更新。' }
  }
  if (id === 'order.refund') {
    if (order.status === '已退款') throw new ToolError('该订单已退款。')
    order.status = '已退款'
    return { ...details(), message: prefix + '已退款。' }
  }
  throw new ToolError('没有注册该内建能力')
}
