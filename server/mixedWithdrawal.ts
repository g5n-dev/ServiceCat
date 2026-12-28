import type { Intent, IntentRule, Session, Task, TurnCaseInfo } from '../shared.ts'
import { normalizeOrderText, orderReference } from './orderReference.ts'
import { refundRefusal, blockedRefund } from './feeAuthorization.ts'
import {
  refundApplicationDecision,
  aliasRefundWithdrawal,
  pausedWithdrawal,
  refundWithdrawalClause,
  refundClauses,
} from './submissionScope.ts'
import { withdrawalChoices } from './withdrawalChoice.ts'

type Operation = 'order.refund' | 'order.cancel'
type Subject = { orderId: string; operation: Operation }
type Retention = NonNullable<TurnCaseInfo['retainedWithdrawal']>
type Status = (session: Session, intent: Intent, operation: string) => string | undefined
type Pending = (session: Session, id: string) => string[] | undefined
type Ledger = (session: Session) => readonly Task[]
const clarify = {
  clarification: '请分别说明要保留、撤回或查询的业务和完整订单号。本次未变更任何申请。',
}
const operationOf = (name: string): Operation => (name === '退款' ? 'order.refund' : 'order.cancel')

// Parse entire clauses. A keyword anywhere in a denial, condition, or
// question cannot authorize its embedded imperative. Bind the number
// before removing spaces, so a broken number cannot become an order.
function clause(raw: string, rules?: IntentRule[]) {
  const { ids, ambiguous } = orderReference(raw)
  if (ambiguous || ids.length > 1 || raw.includes('@')) return
  const orderId = ids[0]
  const normalized = normalizeOrderText(raw)
  if (normalized.includes('@')) return
  const text = (orderId ? normalized.toUpperCase().replace(orderId, '@') : normalized).replace(/\s/g, '')
  const question =
    /^(?:而是问|我问的是|是查|我想查一下|请查看|请查|查一下|查|看看|再查|顺便查)?(?:订单号?|单号)?@的?(退款|取消订单)(?:申请)?的?(?:(?:进度|状态|结果)(?:怎么样了?|如何|呢)?|怎么样了|有没有到账|还在审批吗)\??$/.exec(
      text,
    )
  if (orderId && question)
    return { kind: 'read' as const, orderId, operation: operationOf(question[1]), clause: raw }
  if (orderId && /^(?:订单号?)?@的?订单到哪了\??$/.test(text))
    return { kind: 'read' as const, orderId, operation: 'logistics.query' as const, clause: raw }
  if (orderId && /^(?:订单号?)?@不要退(?:款)?$/.test(text))
    return { kind: 'withdraw' as const, orderId, operation: 'order.refund' as const }
  const command = text.replace(/^(?:但是|但|也)?(?:请帮我|请|帮我|麻烦[你您]?)?(?:只|先)?/, '')
  const action = /^(保留|撤回|撤销|撤|别撤回?|不要撤回?)(.+)$/.exec(command)
  const suffix = /^(.+?)(?:先|也)?(保留|继续办理|继续|撤回|撤销|撤|别撤回?|不要撤回?)$/.exec(command)
  if (rules && orderId && /撤回|撤销|撤掉|取消/.test(raw)) {
    if (refundApplicationDecision(raw) === 'withdraw')
      return { kind: 'withdraw' as const, orderId, operation: 'order.refund' as const }
    const alias = aliasRefundWithdrawal(raw, rules)
    if (alias?.clause === raw)
      return { kind: 'withdraw' as const, orderId, operation: 'order.refund' as const, alias: alias.rule }
  }
  if (!action && !suffix) return
  const [verb, subject] = suffix && !action ? [suffix[2], suffix[1]] : [action![1], action![2]]
  const kind = /^撤/.test(verb)
    ? ('withdraw' as const)
    : /^(?:别|不要)/.test(verb)
      ? ('negative' as const)
      : ('keep' as const)
  const match = /^(?:(?:订单号?|单号)?@(?:订单)?的?)?(退款|取消订单)(?:申请|请求)?$/.exec(subject)
  if (match) return { kind, orderId, operation: operationOf(match[1]) }
  if (orderId && subject === '@的') return { kind, orderId, operation: undefined }
}

// Require one actual, authorized, unstarted write. Do not let the
// human-warning projection select a target, or choose the latest of two
// competing attempts. The evaluation planner has no live receipt journal.
export function waitingOwner(
  session: Session,
  { orderId, operation }: Subject,
  status: Status,
  pending: Pending,
  ledger?: Ledger,
  implicit = false,
) {
  const owners = session.intents.filter((i) => {
    const op = i.orderAttempt?.operation ?? i.type
    return (
      !i.inquiryFor &&
      !i.topicClosed &&
      !i.contextClosed &&
      i.entities.orderId === orderId &&
      (implicit || op === operation) &&
      (pending(session, i.id)?.includes(op) ||
        ['running', 'uncertain', 'failed'].includes(status(session, i, op) ?? ''))
    )
  })
  if (owners.length !== 1) return
  const [owner] = owners
  if ((owner.orderAttempt?.operation ?? owner.type) !== operation) return
  const current = status(session, owner, operation)
  // Only the synchronous evaluator omits the job journal. Its status
  // describes projected approvals, never a permission to execute.
  if (!ledger) return current === 'waiting_approval' ? owner : undefined
  // Approval may precede a DSL delay or pause. Only the live ledger
  // proves that neither a dispatch nor an endpoint receipt took place.
  if (current !== 'waiting_approval' && current !== 'queued' && current !== 'paused') return
  const jobs = ledger(session).filter(
    (t) =>
      t.sessionId === session.id &&
      t.intentId === owner.id &&
      t.input.orderId === orderId &&
      (t.orderOperation ?? t.capabilityId) === operation,
  )
  const [job] = jobs
  if (
    jobs.length !== 1 ||
    job.receipt ||
    job.attempts ||
    job.reconciliation ||
    job.withdrawalRequest ||
    job.status !== current ||
    (owner.orderAttempt && owner.orderAttempt.taskId !== job.id)
  )
    return
  return owner
}

export function retentionStatus(
  session: Session,
  owner: Intent,
  ledger: Ledger | undefined,
  review: boolean,
) {
  const job = ledger?.(session).find(
    (j) =>
      j.intentId === owner.id &&
      (j.orderOperation ?? j.capabilityId) === (owner.orderAttempt?.operation ?? owner.type),
  )
  if (job?.status === 'paused') return review ? '仍处于暂停状态，恢复后需重新审批。' : '仍处于暂停状态。'
  if (job?.status === 'queued' && !review && (job.approvedAt || !job.approval)) return '正在排队等待执行。'
  return '仍需审批。'
}

export function retainedSource(choices: ReturnType<typeof withdrawalChoices>, intentId: string) {
  const warning = choices.get(intentId)?.withdrawalChoice
  const answerId = warning?.human ? warning.messageId : warning?.answer?.messageId
  if (answerId) return { intentId, answerId }
}

// A temporary hold does not resolve a prior dispute. A separately
// numbered positive withdrawal may still close its own application.
export function deferredReview(text: string) {
  return /(?:先|暂时|暂且|暂)(?:别|不(?:要|用)?)撤/.test(text.replace(/\s/g, ''))
}

// Unified withdrawal-scope criterion (the former anonymous inline test).
// A single scoped command names exactly one application to withdraw and
// explicitly leaves every other request untouched (“其他的不要动/别动”).
// In an ordinary conversation (no human-handover dispute) the named,
// not-yet-dispatched application can be closed directly; this only
// cancels a pending application, it never dispatches an external write.
// Ambiguous keep targets (e.g. bare “保留取消订单申请”) do not match and
// keep their protective review instead. This is the single accepted
// criterion; the legacy “oldStrict” alternative that forced every guarded
// target to wait is retired and kept only as a historical counter.
export function isScopedStandaloneCommand(text: string) {
  // The protective suffix is semantic, not punctuation-dependent. Accept
  // common spoken variants without turning a question or a second decision
  // after the suffix into a standalone withdrawal.
  return /其[他余]\s*的?\s*(?:都\s*)?(?:先\s*)?(?:不要动|别动)\s*[。!！.]?$/.test(text)
}

function decisionParts(raw: string) {
  return refundClauses(raw).flatMap((p) =>
    p.split(/同时|并且|并(?!不|非|没)|(?=而是问)/).map((x) => x.trim()),
  )
}
const clean = (text: string) => text.trim().replace(/[。!！.]+$/, '')

// Revalidate the saved read against the exact original words. Never
// grant a write, inherit an ID, or widen the read to its sibling clause.
export function boundWithdrawalRead(raw: string, input: string, intent: Intent) {
  if (raw.length > 180 || !/撤|保留|不要退/.test(raw)) return false
  const parts = decisionParts(clean(raw))
  if (parts.length !== 2 || !parts.includes(input)) return false
  const read = clause(input)
  return (
    read?.kind === 'read' && read.orderId === intent.entities.orderId && read.operation === intent.inquiryFor
  )
}

export function mixedWithdrawal(
  session: Session,
  text: string,
  rules: IntentRule[],
  status: Status,
  pending: Pending,
  ledger?: Ledger,
) {
  if (!/撤|保留|不要退|说的是|继续办理/.test(text)) return
  if (pausedWithdrawal(text)) return clarify
  // Leaving every other request untouched is a single scoped command.
  if (isScopedStandaloneCommand(text)) return
  if (text.length <= 120 && /继续办理|不用撤回了|多久|几天|多长时间|什么时候/.test(text)) {
    const ref = orderReference(text)
    if (!ref.ambiguous && ref.ids.length === 1) {
      const orderId = ref.ids[0]
      const compact = normalizeOrderText(text).toUpperCase().replace(orderId, '@').replace(/\s/g, '')
      const duration =
        /^(?:请问)?(?:撤回(?:订单号?)?@的?退款申请|(?:订单号?)?@的?退款申请撤回)(?:(?:需要|要)?(?:多久|几天|多长时间)|什么时候)(?:能|才)?(?:生效|完成)?[?。.]?$/.test(
          compact,
        )
      if (
        duration ||
        /^(?:请)?(?:继续办理(?:订单)?@的?退款(?:申请)?|保留(?:订单)?@的?退款申请,不用撤回了)[。!.]?$/.test(
          compact,
        )
      ) {
        const owner = waitingOwner(session, { orderId, operation: 'order.refund' }, status, pending, ledger)
        if (owner && refundRefusal({ rules }, session, owner))
          return {
            clarification: duration
              ? '订单 ' +
                orderId +
                ' 的退款撤回要求已记录，原申请不会执行，待办尚未取消。目前无法确认撤回需要多长时间。'
              : blockedRefund(orderId),
          }
      }
    }
  }
  const correction = /说的是.+不是/.test(text)
  const inquiry = /进度|状态|结果|怎么样了|有没有到账|到哪了|还在审批吗/.test(text)
  const keepBoth = /^(?:请)?保留[^,，。;；和]+和[^,，。;；和]+[。！!]?$/u.test(text.trim())
  if (
    !correction &&
    !inquiry &&
    !keepBoth &&
    !/(?:保留|撤|不要退|别动|不要动|保持不变|其他申请不变).*(?:保留|撤|继续|不要退|别动|不要动|保持不变|其他申请不变)/s.test(
      text,
    )
  )
    return
  const raw = clean(text)
  const parts = keepBoth ? raw.split(/和/).map((p) => p.trim()) : decisionParts(raw)
  // The second half can restate one original decision (legacy review).
  if (parts.length === 2 && /^我?不撤回/.test(parts[0]) && /^请?保留原申请$/.test(parts[1])) return
  if (keepBoth) parts[1] = '保留' + parts[1]
  if (parts.length < 2 && !correction && !inquiry) return
  const [a, b] = raw.length <= 180 && parts.length === 2 ? parts.map((p) => clause(p, rules)) : []
  const read = a?.kind === 'read' ? a : b?.kind === 'read' ? b : undefined
  // Even without a handoff, "并非要撤回 A，而是问 B" is a read only.
  // Never pass the denial back through the generic refusal classifier.
  if (inquiry && text.includes('撤')) {
    if (
      read &&
      (!a || !b || a.kind === 'negative' || b.kind === 'negative' || /而是问|我问的是|是查/.test(read.clause))
    )
      return { inquiry: read, clarification: undefined }
    if (
      !read &&
      /(?:非|拒绝|反对|哪里|不|别|没|未|假如|如果|是否|能否).{0,18}撤/s.test(text) &&
      orderReference(raw).ids.length > 1
    )
      return clarify
  }
  let choices: ReturnType<typeof withdrawalChoices> | undefined
  // Two independently numbered commands can resolve existing applications
  // even without a handoff. Ellipsis and read continuations still belong
  // to the normal planner unless an earlier dispute supplies the context.
  const explicitPair =
    a?.orderId &&
    a.operation &&
    b?.orderId &&
    b.operation &&
    (a.kind === 'withdraw' || b.kind === 'withdraw') &&
    (a.kind === 'withdraw' || a.kind === 'keep') &&
    (b.kind === 'withdraw' || b.kind === 'keep')
  if (session.aiIntentStart === undefined && !explicitPair) {
    if (!session.intents.some((i) => i.type === 'unknown')) return
    choices = withdrawalChoices(session)
    if (![...choices.values()].some((c) => c.withdrawalChoice?.answer)) return
  }
  if (correction && orderReference(raw).ids.length > 1) return clarify
  if (parts.length < 2) return
  // A fully numbered refusal may independently veto dispatch, even if
  // the sibling is missing its ID. Resolve both clause orders identically.
  function unresolved() {
    const direct = refundWithdrawalClause(text)
    const alias = !direct ? aliasRefundWithdrawal(text, rules) : undefined
    const request = direct ?? alias?.clause
    if (request) {
      const { ids, ambiguous } = orderReference(request)
      const orderId = ids[0]
      const owner =
        !ambiguous &&
        ids.length === 1 &&
        waitingOwner(session, { orderId, operation: 'order.refund' }, status, pending, ledger)
      if (owner && (!alias || (owner.ruleId === alias.rule.id && owner.type === alias.rule.type)))
        return {
          vetoIntentId: owner.id,
          clarification:
            '已记录订单 ' +
            orderId +
            ' 的退款撤回要求，原退款申请不会执行，待办尚未取消。请分别确认要撤回和保留的业务及完整订单号。',
        }
    }
    return clarify
  }
  if (!a || !b) return unresolved()
  if (a.kind === 'read' && b.kind === 'read') return clarify
  // A question mark may qualify only a fully bound read. Two negative
  // clauses or a pause are not affirmative resolutions of an objection.
  if ((a.kind === 'negative' || b.kind === 'negative') && a.kind !== 'withdraw' && b.kind !== 'withdraw')
    return clarify
  const ids: string[] = [],
    retained: Retention[] = [],
    confirmations: string[] = []
  const seen = new Set<string>()
  for (const [part, other] of [
    [a, b],
    [b, a],
  ]) {
    // A shared heading can govern complementary services. Only "乙的"
    // can elide the service, never the ID of a trailing retained clause.
    const orderId =
      part.orderId ??
      (part === b && other.operation !== part.operation && other.kind !== 'read' ? a.orderId : undefined)
    const operation = part.operation ?? (other.kind !== 'read' ? other.operation : undefined)
    if (!orderId || !operation || (!part.orderId && !other.operation)) return unresolved()
    const key = orderId + ':' + operation
    if (seen.has(key)) {
      if (
        part.kind === 'withdraw' &&
        other.kind === 'withdraw' &&
        parts[0].replace(/^请/, '') === parts[1].replace(/^请/, '')
      )
        continue
      return clarify
    }
    seen.add(key)
    if (part.kind === 'read') continue
    if (operation === 'logistics.query') return clarify
    const owner = waitingOwner(session, { orderId, operation }, status, pending, ledger, !part.operation)
    if (!owner) return unresolved()
    if ('alias' in part && part.alias && (part.alias.id !== owner.ruleId || part.alias.type !== owner.type))
      return clarify
    if (part.kind === 'withdraw') ids.push(owner.id)
    else {
      // An explicit “only withdraw A” paired with the named opposite
      // choice for B identifies both sides of the same review. Without
      // that exclusive selection a temporary “not yet” leaves it open.
      if (
        part.kind === 'negative' &&
        deferredReview(part === a ? parts[0] : parts[1]) &&
        !(
          other.kind === 'withdraw' &&
          other.orderId &&
          part.orderId &&
          other.operation === part.operation &&
          /^(?:请)?只撤/.test((other === a ? parts[0] : parts[1]).replace(/\s/g, ''))
        )
      ) {
        confirmations.push(
          '订单 ' +
            orderId +
            ' 的' +
            (operation === 'order.refund' ? '退款' : '取消订单') +
            '申请未变更，仍需核实。',
        )
        continue
      }
      // An older refusal cannot be reversed by keeping this task. Its
      // protection must not hide an independent withdrawal or inquiry.
      if (operation === 'order.refund' && refundRefusal({ rules }, session, owner)) {
        confirmations.push(blockedRefund(orderId))
        continue
      }
      const source = retainedSource((choices ??= withdrawalChoices(session)), owner.id)
      if (source) retained.push(source)
      confirmations.push(
        '订单 ' +
          orderId +
          ' 的' +
          (operation === 'order.refund' ? '退款' : '取消订单') +
          '申请已确认保留，' +
          retentionStatus(session, owner, ledger, !!source),
      )
    }
  }
  // Two separate commands require two fully named applications. Neither
  // a shared number nor an omitted service can authorize the second one.
  if (ids.length > 1 && (!a.orderId || !b.orderId || !a.operation || !b.operation)) return clarify
  return { ids, retained, summary: confirmations.join('\n') || undefined, read }
}
