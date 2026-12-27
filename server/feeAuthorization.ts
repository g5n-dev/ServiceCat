import { orderReference } from './orderReference.ts'
import { aliasRefundWithdrawal, refundWithdrawalClause } from './submissionScope.ts'
import { indexSession } from '../requestHistory.ts'
import type { Intent, Session, State, Task } from '../shared.ts'
import { attemptOperation } from '../receiptHistory.ts'
import { confirmsFee } from './orderConsultation.ts'
import { feeDecisions, feeSignals } from './feeDecision.ts'
import { revokedFee } from './feeWithdrawal.ts'
import { closureInterval, closedOrder } from './journalPosition.ts'

// Reconstruct peers at each historical withdrawal. A definitely open peer
// makes the request ambiguous. A missing boundary alone cannot prove that
// an otherwise unique authorization was still in force.
function timeline(state: State, session: Session, owner: Intent, implicit = false) {
  const order = owner.entities.orderId
  type Interval = ReturnType<typeof closureInterval>
  const attempts = new Map<string, Interval[]>()
  for (const t of state.tasks) {
    if (
      t.sessionId !== session.id ||
      t.intentId === owner.id ||
      (!implicit && t.input.orderId !== order) ||
      !attemptOperation(t)
    )
      continue
    const rows = attempts.get(t.intentId) ?? []
    rows.push(closedOrder(t) ? closureInterval(t, session) : { lower: Infinity, upper: Infinity })
    attempts.set(t.intentId, rows)
  }
  const positions = new Map<string, number>()
  session.messages.forEach((m, index) => {
    if (m.role === 'user' && !positions.has(m.id)) positions.set(m.id, index)
  })
  const prior: { index: number; op: string; same: boolean; jobs?: Interval[] }[] = []
  for (const i of session.intents) {
    if (i === owner || (!implicit && i.entities.orderId !== order) || !i.messageId) continue
    const index = positions.get(i.messageId)
    if (index === undefined || (!i.feeQuote && !confirmsFee(session.messages[index].text, state.rules)))
      continue
    const jobs = attempts.get(i.id)
    // A stale price can block the request before any write is planned.
    // An untraceable attempt is different and must remain a candidate.
    if (!jobs && i.status === 'blocked' && !i.orderAttempt) continue
    prior.push({ index, op: i.orderAttempt?.operation ?? i.type, same: i.entities.orderId === order, jobs })
  }
  return (n: number, operation?: string) => {
    // 'Keep the cancellation on A, only withdraw refund consent' has
    // no second ID. Prove both that the retained action was still open
    // and that there was no other eligible refund, even on another order.
    let retained = !implicit
    let maybeRetained = false
    let unknown = false
    for (const peer of prior) {
      if (peer.index >= n) continue
      const keep =
        implicit && peer.same && peer.op === (operation === 'order.refund' ? 'order.cancel' : 'order.refund')
      if (!keep && operation && peer.op !== operation) continue
      const open = peer.jobs?.some((interval) => interval && n <= interval.lower)
      const gap = !peer.jobs || peer.jobs.some((interval) => !interval || n < interval.upper)
      if (keep) {
        if (open) retained = true
        else if (gap) maybeRetained = true
      } else if (open) return 'ambiguous'
      else if (gap) unknown = true
    }
    if (!retained) return maybeRetained ? 'unverified' : 'ambiguous'
    return unknown ? 'unverified' : 'withdrawn'
  }
}

type Scope = NonNullable<ReturnType<typeof revokedFee>> & {
  application?: true
  alias?: { id: string; type: string }
}
type Rules = Pick<State, 'rules'>
function withdrawal(text: string, state: Rules, applicationOnly: boolean): Scope | undefined {
  // A standalone question cannot revoke an application. Keep compound
  // turns intact: a different clause may still give an explicit command.
  if (/[?？]/.test(text) && !/[,;。]/.test(text.normalize('NFKC'))) return
  const direct = refundWithdrawalClause(text)
  const alias = direct ? undefined : aliasRefundWithdrawal(text, state.rules)
  const clause = direct ?? alias?.clause
  if (clause) {
    const ref = orderReference(clause)
    if (!ref.ambiguous && ref.ids.length === 1)
      return {
        orderId: ref.ids[0],
        operation: 'order.refund',
        application: true,
        ...(alias && { alias: { id: alias.rule.id, type: alias.rule.type } }),
      }
    return
  }
  if (applicationOnly) return
  const signals = feeSignals(text)
  if (!signals?.withdrawal) return
  return (signals.parts && feeDecisions(text, state.rules, signals.parts)?.revoke) ?? revokedFee(text)
}

function target(scope: Scope) {
  return scope.orderId ?? scope.retainedOrderId
}

// All eligible targets for this session must be native IDs. If the
// entire message has exactly one eight-digit run after normalization,
// any matching native target must have those same digits. Never use this
// test as proof of consent, or join digit fragments.
function otherOrder(text: string, orders: ReadonlySet<string>) {
  const match = /^\D*(SC\d{8})\D*$/i.exec(text.normalize('NFKC'))
  return !!match && !orders.has(match[1].toUpperCase())
}

type Match = { scope: Scope; n: number }
function scan(
  state: Rules,
  session: Session,
  start: number,
  accept: (match: Match) => boolean,
  applicationOnly = false,
  filter?: string | ReadonlySet<string>,
) {
  let last: string | undefined
  let scope: Scope | undefined
  let phrases: Map<string, Scope | undefined> | undefined
  for (let n = start; n < session.messages.length; n++) {
    const m = session.messages[n]
    if (m.role !== 'user' || m.attachments?.length || m.phoneControl || m.caseInfo?.humanOnly) continue
    // Only candidate turns displace the last parse. Interleaved small
    // talk must not force repeated parsing of the same fee question.
    // The match's message index and authority are always evaluated anew.
    if (last !== m.text) {
      // Both built-in and alias application grammars require an explicit
      // withdrawal verb. Fee-only questions cannot veto the application.
      if (
        applicationOnly
          ? !/撤回|撤销|撤掉|取消/.test(m.text)
          : !/[撤取收]|不再授权|不算了|revoke|withdraw|cancel/i.test(m.text)
      )
        continue
      last = m.text
      // Preserve the cheap literal check for individual approval
      // reviews. Staff projections must consider all requested orders.
      const unrelated =
        typeof filter === 'string'
          ? filter &&
            !last.includes(filter) &&
            /^SC\d{8}$/.test(filter) &&
            !/[^\x00-\x7f\u4e00-\u9fff]/.test(last) &&
            /^\D*SC\d{8}\D*$/.test(last)
          : filter && otherOrder(last, filter)
      if (unrelated) scope = undefined
      else if (phrases?.has(last)) scope = phrases.get(last)
      else {
        scope = withdrawal(last, state, applicationOnly)
        // Staff projections scan to the end. Only a later non-adjacent
        // repetition needs this small local dictionary. Do not memoize
        // positions, fee links, authority or results across projections.
        if (
          typeof filter !== 'string' &&
          n + 2 < session.messages.length &&
          last.length <= 512 &&
          (phrases?.size ?? 0) < 16
        )
          (phrases ??= new Map()).set(last, scope)
      }
    }
    if (scope && target(scope) && accept({ scope, n })) return
  }
}

function sameApplication(scope: Scope, owner: Intent) {
  return (
    scope.application &&
    scope.orderId === owner.entities.orderId &&
    (!scope.alias || (owner.ruleId === scope.alias.id && owner.type === scope.alias.type))
  )
}

// An explicit refusal of the refund itself overrides an employee review.
// Resolve it from the journal, never a cached staff row, and pin the first
// effective refusal even if the customer sends a later status question.
export function refundRefusal(
  state: Rules,
  session: Session,
  owner: Intent,
  known?: Match[],
  anchor?: number,
) {
  if (!owner.messageId || !owner.entities.orderId || owner.inquiryFor) return
  const at = anchor ?? session.messages.findIndex((m) => m.id === owner.messageId && m.role === 'user')
  if (at < 0 || at === session.messages.length - 1) return
  let source: Task['refundWithdrawalSource']
  function match({ n, scope }: Match) {
    if (n <= at || !sameApplication(scope, owner)) return false
    const m = session.messages[n]
    source = { messageId: m.id, at: m.createdAt }
    return true
  }
  if (known) known.some(match)
  else scan(state, session, at + 1, match, true, owner.entities.orderId)
  return source
}

export function blockedRefund(orderId: string) {
  return (
    '订单 ' +
    orderId +
    ' 的退款撤回要求已记录，原申请不会执行。请先确认撤回原申请。如仍需退款，请在撤回后重新申请。'
  )
}

type Verdict = 'application' | 'withdrawn' | 'unverified'
export function withdrawnAfter(
  state: State,
  session: Session,
  owner: Intent,
  at: number,
  operation: string,
  consent: boolean,
  known?: Match[],
) {
  const orderId = owner.entities.orderId
  if (!orderId || at < 0 || at === session.messages.length - 1 || (!consent && operation !== 'order.refund'))
    return
  let uncertain = false
  let verdict: Verdict | undefined
  let ambiguous: ReturnType<typeof timeline> | undefined
  let implicit: ReturnType<typeof timeline> | undefined
  function accept({ scope, n }: Match) {
    if (n <= at || target(scope) !== orderId || (scope.operation && scope.operation !== operation))
      return false
    // Withdrawing the application itself also covers ordinary unpriced refunds.
    if (scope.application) {
      if (!sameApplication(scope, owner)) return false
      verdict = 'application'
      return true
    }
    if (!consent) return false
    const linked = session.messages[n].caseInfo?.feeClarification?.intentId
    if (linked) {
      if (linked !== owner.id) return false
      verdict = 'withdrawn'
      return true
    }
    const check = scope.retainedOrderId
      ? (implicit ??= timeline(state, session, owner, true))
      : (ambiguous ??= timeline(state, session, owner))
    const result = check(n, scope.operation)
    if (result === 'withdrawn') {
      verdict = result
      return true
    }
    if (result === 'unverified') uncertain = true
    return false
  }
  if (known) known.some(accept)
  else scan(state, session, at + 1, accept, false, orderId)
  return verdict ?? (uncertain ? 'unverified' : undefined)
}

// Parse each transcript at most once per staff response. Do not call the
// knowledge service for list rows or cache an approval across snapshots.
function reviewIndex(state: State, s: Session, orders: ReadonlySet<string>) {
  const matches = new Map<string, Match[]>()
  let filter: ReadonlySet<string> | undefined = orders
  for (const id of orders) {
    if (!/^SC\d{8}$/.test(id)) {
      filter = undefined
      break
    }
  }
  scan(
    state,
    s,
    0,
    (m) => {
      const id = target(m.scope)!
      if (!orders.has(id)) return false
      const list = matches.get(id) ?? []
      list.push(m)
      matches.set(id, list)
      return false
    },
    false,
    filter,
  )
  return { matches, index: matches.size ? indexSession(s) : undefined }
}

export function staffFeeTasks(state: State, tasks: Task[]) {
  const output = tasks.slice()
  let sessions: Map<string, Session> | undefined
  type Row = { index: number; operation: NonNullable<ReturnType<typeof attemptOperation>>; order: string }
  const groups = new Map<Session, { orders: Set<string>; rows: Row[] }>()
  for (let index = 0; index < tasks.length; index++) {
    const t = tasks[index]
    if (t.status !== 'waiting_approval' || t.sandbox || t.attempts || t.receipt) continue
    const operation = attemptOperation(t)
    if (!operation || typeof t.input.orderId !== 'string') continue
    const order = t.input.orderId
    sessions ??= new Map(state.sessions.map((s) => [s.id, s]))
    const s = sessions.get(t.sessionId)
    if (!s) continue
    let group = groups.get(s)
    if (!group) {
      group = { orders: new Set(), rows: [] }
      groups.set(s, group)
    }
    group.orders.add(order)
    group.rows.push({ index, operation, order })
  }
  // Only the requested rows constrain parsing. A decision about their
  // authority must still see the full journal and all peer tasks.
  for (const [s, group] of groups) {
    const review = reviewIndex(state, s, group.orders)
    if (!review.index) continue
    for (const { index, operation, order } of group.rows) {
      const t = tasks[index]
      const matches = review.matches.get(order)
      if (!matches) continue
      const i: Intent = s.intents[review.index.intents.get(t.intentId) ?? -1]
      if (!i?.messageId || i.entities.orderId !== order) continue
      const at = review.index.messages.get(i.messageId) ?? -1
      if (at < 0 || s.messages[at].role !== 'user') continue
      const source = operation === 'order.refund' && refundRefusal(state, s, i, matches, at)
      if (source) {
        output[index] = { ...t, refundApplicationWithdrawn: true, refundWithdrawalSource: source }
        continue
      }
      const reason = withdrawnAfter(
        state,
        s,
        i,
        at,
        operation,
        !!i.feeQuote || confirmsFee(s.messages[at].text, state.rules),
        matches,
      )
      if (reason === 'withdrawn') output[index] = { ...t, feeAuthorizationWithdrawn: true }
      if (reason === 'unverified') output[index] = { ...t, feeAuthorizationUnverified: true }
    }
  }
  return output
}
