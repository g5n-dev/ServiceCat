import { useMemo, useRef, useLayoutEffect, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { Intent, Session, State, Task } from '../shared'
import { feeDecisionText } from '../feeDecision'
import { indexSession } from '../requestHistory'
import { orderAttempts, attemptOperation } from '../receiptHistory'
import { lookupHistory, type LookupRecord } from '../lookupHistory'
import { grantRevoked, refundBlocked } from './requestEvidence'
import { recordedLookup } from './KnowledgeCitation'
import { fromApproval, navigateHash, openMessage, stampLink, visit, type QuoteLink } from './navigation'
import { useT } from './i18n'
import { api, Status } from './ui'
import './fee-quote.css'

type FeeIssue = 'withdrawn' | 'unverified' | 'application' | 'blockedRefund'
export function feeAuthorization(task: Task): FeeIssue | undefined {
  if (task.status !== 'waiting_approval' || task.sandbox || task.receipt) return
  if (refundBlocked(task)) return 'blockedRefund'
  if (task.refundApplicationWithdrawn) return 'application'
  if (task.feeAuthorizationWithdrawn) return 'withdrawn'
  if (task.feeAuthorizationUnverified) return 'unverified'
}
export const feeLabel = {
  blockedRefund: '退款已拦截',
  application: '退款申请已撤回',
  withdrawn: '费用授权已撤回',
  unverified: '费用授权待核实',
}
export const feeNotice = {
  blockedRefund: '客户已要求撤回退款，原申请不会执行。请核对原话并取消待办。',
  application: '顾客已撤回退款申请。请取消待办，勿按原申请办理。',
  withdrawn: '顾客已撤回本次费用授权。请取消待办，勿按原申请办理。',
  unverified: '无法核实原费用授权。请先回到会话核对，取消待办后请顾客重新确认费用和申请。',
}
export function FeeStatus({ task, issue = feeAuthorization(task) }: { task: Task; issue?: FeeIssue }) {
  const tr = useT()
  return issue ? (
    <span className="tag orange fee-issue">{tr(feeLabel[issue])}</span>
  ) : (
    <Status value={task.status} />
  )
}

type Proof = {
  question: string
  replyId: string
  lookupId: string
  answer: string
  title: string
  revision: string
  ordinal: number
  ruleId?: string
  request: string
  taskId: string
  operation: NonNullable<Task['orderOperation']>
  createdAt: number
  capabilityId: string
  intentId: string
  orderId: string
  position: number
  split: boolean
  authorization?: FeeIssue
  status: Task['status']
}
type Quote = Proof | null | undefined

// The customer may have received multiple revisions with the same title.
// Read exactly the delivered message, never today's search or another quote.
function verifiedQuotes(session: Session, tasks: readonly Task[], lookups?: Map<string, LookupRecord>) {
  const verified = new Map<string, Proof>()
  const intents = session.intents.filter((i) => i.feeQuote)
  if (!intents.length || session.sandbox || session.demo || session.simulation) return verified
  const history = lookups ?? lookupHistory(session, tasks)
  const index = indexSession(session)
  const rows = orderAttempts(session, tasks, {})
  const attempts = new Map(rows?.map((row) => [row.owner.id, row]))
  // A broken task in a different order must not invalidate this one.
  // Only re-index damaged histories and only once per affected scope.
  if (!rows) {
    const visited = new Set<string>()
    for (const i of intents) {
      const operation = i.orderAttempt?.operation
      const orderId = i.entities.orderId
      if (!i.feeDecision || !operation || !orderId) continue
      const key = operation + '/' + orderId
      if (visited.has(key)) continue
      visited.add(key)
      for (const row of orderAttempts(session, tasks, { operation, orderId }) ?? [])
        attempts.set(row.owner.id, row)
    }
  }
  // The customer's short question may inherit its order from an earlier
  // inquiry. Resolve only verified links and keep this a single pass.
  const roots = new Map<string, string>()
  for (const message of session.messages) {
    const record = history.get(message.id)
    if (!record?.task || record.unverified !== false) continue
    const parent = session.intents[index.intents.get(record.task.intentId) ?? -1]?.feeFollowUp?.messageId
    if (parent) {
      const root = roots.get(parent)
      if (root) roots.set(message.id, root)
    } else {
      const matches = [
        ...message.text.normalize('NFKC').matchAll(/(?<![a-z0-9_-])S[ \t]*C[ \t]*(\d{8})(?![a-z0-9_-])/gi),
      ]
      if (matches.length === 1) roots.set(message.id, 'SC' + matches[0][1])
    }
  }
  const replies = new Map<string, number>()
  for (const m of session.messages)
    if (m.turnId && m.source && (m.role === 'assistant' || m.role === 'system'))
      replies.set(m.turnId, 1 + (replies.get(m.turnId) ?? 0))
  const ordinals = new Map(session.messages.filter((m) => m.role === 'user').map((m, i) => [m.id, i + 1]))
  for (const i of intents) {
    const ref = i.feeQuote!
    const request = i.messageId
    const row = attempts.get(i.id)
    const orderId = i.entities.orderId
    if (!request || !orderId || !row || row.owner !== i || !i.orderAttempt) continue
    const question = index.messages.get(ref.messageId) ?? -1
    const replyIndex = index.messages.get(ref.replyId) ?? -1
    if (question < 0 || replyIndex <= question || replyIndex >= (index.messages.get(request) ?? -1)) continue
    const text = session.messages[index.messages.get(request)!].text
    const input = feeDecisionText(text, orderId)
    if (
      !input ||
      replies.get(ref.messageId) !== 1 ||
      row.task.input.text !== input ||
      (i.feeDecision ? roots.get(ref.messageId) !== orderId : input !== text)
    )
      continue
    const reply = session.messages[replyIndex]
    const record = history.get(ref.messageId)
    if (
      !record?.task ||
      record.task.id !== ref.taskId ||
      record.task.agentId !== session.agentId ||
      reply.turnId !== ref.messageId ||
      !reply.source
    )
      continue
    const owner = session.intents[index.intents.get(record.task.intentId) ?? -1]
    const service =
      row.operation === 'order.refund' ? '退款' : row.operation === 'order.cancel' ? '取消订单' : undefined
    if (
      !service ||
      !owner ||
      owner.status !== 'completed' ||
      owner.messageId !== ref.messageId ||
      record.unverified !== false ||
      owner.feeContext?.service !== service
    )
      continue
    const hit = recordedLookup({ session, reply, lookup: record })
    const ordinal = ordinals.get(ref.messageId)
    if (!ordinal || !hit?.message || reply.text !== hit.message || hit.revision !== ref.revision) continue
    verified.set(i.id, {
      request,
      orderId,
      taskId: row.task.id,
      operation: row.operation,
      createdAt: row.task.createdAt,
      capabilityId: row.task.capabilityId,
      intentId: i.id,
      status: row.task.status,
      split: !!i.feeDecision,
      authorization: feeAuthorization(row.task),
      position: text.indexOf(input),
      ruleId: owner.ruleId,
      question: ref.messageId,
      replyId: ref.replyId,
      lookupId: ref.taskId,
      answer: hit.message,
      title: reply.source.title,
      revision: ref.revision,
      ordinal,
    })
  }
  return verified
}

export function useChatQuotes(session: Session, tasks: Task[], lookups: Map<string, LookupRecord>) {
  return useMemo(() => {
    const messages = new Map<string, Proof[]>()
    for (const proof of verifiedQuotes(session, tasks, lookups).values()) {
      const group = messages.get(proof.request)
      if (group) group.push(proof)
      else messages.set(proof.request, [proof])
    }
    for (const group of messages.values()) if (group.length > 1) group.sort((a, b) => a.position - b.position)
    return messages
  }, [session, tasks, lookups])
}

type Check = {
  ref?: Intent['feeQuote']
  valid: boolean
  checkedAt: number
  expiresAt?: number
  reason?: FeeIssue
}
type Result = { token: symbol; status: 'valid' | 'stale' | FeeIssue | 'error' }

// Revalidate just the selected proposal. A snapshot of the published
// article cannot detect contradictory prices or an expiring review period.
export function useQuoteReview(
  task: Task,
  session: Session | undefined,
  intent: Intent | undefined,
  state: State,
  confirming: boolean,
) {
  const projected = feeAuthorization(task)
  const ref = attemptOperation(task) ? intent?.feeQuote : undefined
  // TaskDetail is keyed by task ID. Losing the original reference while
  // the dialog is open must not turn it into an unquoted approval.
  const [initial] = useState(ref)
  const proof = useMemo(() => {
    if (
      initial &&
      (!ref ||
        ref.taskId !== initial.taskId ||
        ref.messageId !== initial.messageId ||
        ref.replyId !== initial.replyId ||
        ref.revision !== initial.revision)
    )
      return null
    return ref && session && intent
      ? (verifiedQuotes(session, state.tasks).get(intent.id) ?? null)
      : undefined
  }, [ref, initial, session, intent, state.tasks])
  const required =
    !!(ref || initial || (intent?.feeDecision && attemptOperation(task))) &&
    task.status === 'waiting_approval' &&
    !task.receipt &&
    !task.sandbox
  const revoked =
    required &&
    session &&
    (grantRevoked(state, session, 'knowledge.query') ||
      (proof &&
        !state.rules.some(
          (r) =>
            r.id === proof.ruleId &&
            r.enabled &&
            r.type === 'knowledge.query' &&
            r.capabilityId === 'knowledge.query',
        )))
  const version = required
    ? state.events.findLast((e) => /^knowledge\.(published|verified|withdrawn|deleted)$/.test(e.type))?.id
    : undefined
  const [result, show] = useState<Result>()
  const [round, update] = useState(0)
  const retry = () => update((n) => n + 1)
  const key =
    required && proof && !revoked
      ? JSON.stringify([task.id, task.updatedAt, ref, version, projected, confirming, round])
      : undefined
  // Opening and then closing the dialog can return to the same key while
  // the intervening check is still pending. Each visit needs its own result.
  const token = useMemo(() => (key ? Symbol() : undefined), [key])
  useLayoutEffect(() => {
    if (!token) {
      show(undefined)
      return
    }
    const controller = new AbortController()
    const signal = controller.signal
    let timeout: number | undefined
    const start = performance.now()
    const check = async (token: symbol) => {
      try {
        const data = await api<Check>(
          '/tasks/' + encodeURIComponent(task.id) + '/fee-quote',
          undefined,
          'GET',
          AbortSignal.any([signal, AbortSignal.timeout(12000)]),
        )
        if (signal.aborted) return
        if (
          typeof data?.valid !== 'boolean' ||
          (data.valid && data.reason !== undefined) ||
          !Number.isFinite(data.checkedAt) ||
          (data.expiresAt !== undefined && !Number.isFinite(data.expiresAt))
        )
          throw new Error()
        if (
          !data.valid &&
          (data.reason === 'application' || data.reason === 'withdrawn' || data.reason === 'unverified')
        ) {
          show({ token, status: data.reason })
          return
        }
        const remaining =
          data.expiresAt === undefined
            ? Infinity
            : data.expiresAt - data.checkedAt - (performance.now() - start)
        const same =
          data.ref &&
          ref &&
          ref.taskId === data.ref.taskId &&
          ref.messageId === data.ref.messageId &&
          ref.revision === data.ref.revision &&
          ref.replyId === data.ref.replyId
        const valid = data.valid && same && remaining > 0
        show({ token, status: valid ? 'valid' : 'stale' })
        if (valid && Number.isFinite(remaining))
          timeout = window.setTimeout(retry, Math.min(remaining, 2147483647))
      } catch {
        if (!signal.aborted) show({ token, status: 'error' })
      }
    }
    void check(token)
    return () => {
      controller.abort()
      clearTimeout(timeout)
    }
  }, [token, task.id])
  useLayoutEffect(() => {
    if (!required) return
    const focus = () => {
      if (!document.hidden) retry()
    }
    window.addEventListener('focus', focus)
    document.addEventListener('visibilitychange', focus)
    return () => {
      window.removeEventListener('focus', focus)
      document.removeEventListener('visibilitychange', focus)
    }
  }, [required])
  const status = token && result?.token === token ? result.status : undefined
  // A delayed or failed check must never erase a hold in the staff snapshot.
  const authorization =
    projected ??
    (status === 'application' || status === 'withdrawn' || status === 'unverified' ? status : undefined)
  const issue = authorization
    ? feeNotice[authorization]
    : !required
      ? undefined
      : revoked
        ? '知识查询授权已变更，请核对授权或取消任务。'
        : !proof
          ? '无法核对原报价和客户收到的回复。请取消任务，重新询价后再申请。'
          : !status
            ? '正在核对原报价…'
            : status === 'error'
              ? '暂时无法核对报价。请重试后再批准。'
              : status === 'stale'
                ? '原报价已失效。请取消任务，重新询价并请客户确认后再申请。'
                : undefined
  return { proof, issue, authorization, retry: !authorization && status === 'error' ? retry : undefined }
}
export type QuoteReview = ReturnType<typeof useQuoteReview>

export function QuoteEvidence({
  proof,
  locate,
  openTask,
  current,
  retry,
}: {
  proof: Quote
  openTask?: () => void
  current?: boolean
  locate?: (id: string) => void
  retry?: () => void
}) {
  const tr = useT()
  if (!proof) return null
  const heading = tr('第 {n} 轮报价').replace('{n}', String(proof.ordinal))
  return (
    <section
      className="fee-quote"
      aria-label={openTask ? proof.orderId : undefined}
      aria-current={current || undefined}
    >
      {openTask ? (
        <header>
          <strong>{proof.orderId}</strong>
          {proof.authorization ? (
            <span className="tag orange fee-issue">{tr(feeLabel[proof.authorization])}</span>
          ) : (
            <Status value={proof.status} />
          )}
        </header>
      ) : (
        <strong>{heading}</strong>
      )}
      <div>{proof.answer}</div>
      <small>
        {openTask ? heading : proof.title} · {tr(openTask ? '修订号' : '文档版本')}{' '}
        <code title={proof.title + ' · ' + proof.revision}>{proof.revision.slice(0, 8)}</code>
      </small>
      {!openTask && <small>{tr('报价不代表客户授权。')}</small>}
      {(locate || retry) && (
        <div className="fee-quote-links">
          {locate && (
            <button
              className="op-link"
              type="button"
              data-request-source={proof.question}
              data-quote-action="question"
              aria-label={openTask ? tr('查看询价原话') + ' · ' + proof.orderId : undefined}
              onClick={() => locate(proof.question)}
            >
              {tr('查看询价原话')} <ArrowUpRight size={13} aria-hidden="true" />
            </button>
          )}
          {openTask && (
            <button
              className="op-link"
              type="button"
              data-quote-action="task"
              aria-label={tr('查看申请') + ' · ' + proof.orderId}
              onClick={openTask}
            >
              {tr('查看申请')} <ArrowUpRight size={13} aria-hidden="true" />
            </button>
          )}
          {retry && (
            <button type="button" className="btn sm" onClick={retry}>
              {tr('重试核价')}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

function quoteLink() {
  const entry = visit()
  const ref = entry?.quote
  if (!ref || typeof ref.previous !== 'string' || ref.previous !== entry?.previous) return
  const [path, params] = ref.previous.split('?')
  if (
    path === '#sessions/' + encodeURIComponent(ref.id) &&
    new URLSearchParams(params).get('message') === ref.request
  )
    return ref
}
export function fromQuote(id: string, message: string, proofs: Map<string, Proof[]>) {
  const back = quoteLink()
  return !!(
    back?.action === 'question' &&
    back.id === id &&
    back.question === message &&
    proofs.get(back.request)?.some((p) => sameQuote(p, back))
  )
}

// Bind the original clause without copying customer text, order numbers,
// or prices to browser history. Each order must still pass verifiedQuotes.
function identity(proof: Proof) {
  return {
    request: proof.request,
    position: proof.position,
    taskId: proof.taskId,
    intentId: proof.intentId,
    question: proof.question,
    revision: proof.revision,
    replyId: proof.replyId,
    lookupId: proof.lookupId,
    operation: proof.operation,
    createdAt: proof.createdAt,
    capabilityId: proof.capabilityId,
  }
}
function sameQuote(proof: Proof, ref: QuoteLink) {
  return (
    proof.taskId === ref.taskId &&
    proof.createdAt === ref.createdAt &&
    proof.operation === ref.operation &&
    proof.capabilityId === ref.capabilityId &&
    proof.intentId === ref.intentId &&
    proof.position === ref.position &&
    proof.question === ref.question &&
    proof.request === ref.request &&
    proof.revision === ref.revision &&
    proof.replyId === ref.replyId &&
    proof.lookupId === ref.lookupId
  )
}
// A damaged price reference disables approval. If the separate order
// journal still proves this exact pending request, retain its cancellation
// path. Never substitute another attempt or a newly associated quote.
function originalPending(session: Session, tasks: readonly Task[], ref: QuoteLink) {
  if (session.sandbox || session.demo || session.simulation) return
  const { operation } = ref
  const orderId = session.intents.find((i) => i.id === ref.intentId)?.entities.orderId
  const text = session.messages.find((m) => m.id === ref.request && m.role === 'user')?.text
  const clause = text && orderId && feeDecisionText(text, orderId)
  if (!orderId || !text || !clause || text.indexOf(clause) !== ref.position) return
  const row = orderAttempts(session, tasks, { operation, orderId })?.find(
    (r) => r.task.id === ref.taskId && r.operation === operation && r.task.input.orderId === orderId,
  )
  if (!row || row.owner.id !== ref.intentId || row.owner.messageId !== ref.request || !row.owner.feeDecision)
    return
  const { task } = row
  if (
    task.input.text === clause &&
    task.createdAt === ref.createdAt &&
    task.capabilityId === ref.capabilityId &&
    task.status === 'waiting_approval' &&
    !task.sandbox &&
    !task.receipt
  )
    return task
}
export function quoteTaskVisit(state: State, id?: string) {
  const ref = quoteLink()
  if (!ref || ref.action === 'question' || ref.taskId !== id) return
  const session = state.sessions.find((s) => s.id === ref.id)
  const proof = session && verifiedQuotes(session, state.tasks).get(ref.intentId)
  const turns = session?.messages.filter((m) => m.role === 'user') ?? []
  const index = turns.findIndex((m) => m.id === ref.request)
  const query = index >= 0 && index === turns.findLastIndex((m) => m.id === ref.request) ? index + 1 : 0
  const valid = query && proof && sameQuote(proof, ref)
  const task = valid
    ? state.tasks.find((t) => t.id === ref.taskId)
    : !proof && session && query
      ? originalPending(session, state.tasks, ref)
      : undefined
  return { task, query, action: valid ? proof.ordinal : 0, quote: true, readId: undefined }
}

// The approval shortcut and the card must pin the same user turn even if
// another message arrives while the reviewer is reading the quote.
export function openChatQuote(id: string, proof: Proof, action: QuoteLink['action']) {
  const params = new URLSearchParams(location.hash.split('?')[1])
  params.set('message', proof.request)
  navigateHash('sessions/' + encodeURIComponent(id) + '?' + params, true)
  const previous = location.hash
  const ref = { ...identity(proof), id, previous, action }
  const source = visit()
  if (source) stampLink(source, { quoteFocus: ref })
  if (action === 'question') openMessage(id, proof.question)
  else navigateHash('executions/' + encodeURIComponent(proof.taskId))
  const next = visit()
  if (source && next && next.key !== source.key && next.previous === previous) stampLink(next, { quote: ref })
}
function ChatQuote({ proof, id }: { proof: Proof; id: string }) {
  const box = useRef<HTMLDivElement>(null)
  // Keep the selected sibling marked while live updates replace the proof.
  // Moving keyboard focus is a one-time effect of the return itself.
  const picked = visit()?.quoteFocus
  const selected =
    picked?.id === id && picked.previous === location.hash && picked.request === proof.request
      ? sameQuote(proof, picked)
      : fromApproval(id, proof.request, proof.taskId)
  useLayoutEffect(() => {
    const source = visit()
    const saved = source?.quoteFocus
    if (
      !saved ||
      saved.restored ||
      saved.id !== id ||
      saved.previous !== location.hash ||
      !sameQuote(proof, saved)
    )
      return
    const frame = requestAnimationFrame(() => {
      const live = visit()
      if (
        !live ||
        live.key !== source.key ||
        live.quoteFocus?.taskId !== proof.taskId ||
        location.hash !== saved.previous
      )
        return
      stampLink(live, { quoteFocus: { ...saved, restored: true } })
      // A withdrawn or resolved request no longer has a pending shortcut.
      // Its own historical card remains the safe fallback, never its sibling.
      const pending =
        saved.action === 'pending' && box.current
          ? Array.from(
              box.current
                .closest('.conversation')
                ?.querySelectorAll<HTMLButtonElement>('[data-pending-quote]') ?? [],
            ).find((b) => b.dataset.pendingQuote === proof.taskId)
          : undefined
      const button =
        pending ??
        box.current?.querySelector<HTMLButtonElement>(
          '[data-quote-action="' + (saved.action === 'pending' ? 'task' : saved.action) + '"]',
        )
      button?.focus({ preventScroll: true })
      button?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [proof, id])
  return (
    <div ref={box}>
      <QuoteEvidence
        proof={proof}
        current={(proof.split || !!proof.authorization) && selected}
        locate={() => openChatQuote(id, proof, 'question')}
        openTask={proof.split || proof.authorization ? () => openChatQuote(id, proof, 'task') : undefined}
      />
    </div>
  )
}
export function ChatQuotes({ proofs, id }: { proofs: Proof[]; id: string }) {
  const tr = useT()
  return (
    <>
      {proofs.map((proof) => (
        <ChatQuote key={proof.taskId} proof={proof} id={id} />
      ))}
      {proofs.some((p) => p.split || p.authorization) && (
        <small className="fee-quote-note">{tr('报价不代表客户授权。')}</small>
      )}
    </>
  )
}
