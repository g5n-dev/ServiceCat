import { useLayoutEffect, useMemo, useRef } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { Message, Session, State, Task } from '../shared'
import { attemptOperation, orderAttempts } from '../receiptHistory'
import { indexSession } from '../requestHistory'
import { grantRevoked } from './requestEvidence'
import { currentDraft, navigateHash, seedVisitState, visit } from './navigation'
import { useT } from './i18n'

type Link = { task: Task; origin: string }

// The clarification made no request of its own. Only a saved, earlier
// attempt can supply its source. Never infer a link from a quoted order
// number, the current queue, or the latest matching action.
function feeLinks(session: Session, tasks: Task[]) {
  const links = new Map<string, Link>()
  if (
    session.demo ||
    session.sandbox ||
    session.simulation ||
    !session.messages.some((m) => m.caseInfo?.feeClarification?.intentId)
  )
    return links
  const attempts = orderAttempts(session, tasks, {})
  if (!attempts) return links
  const byId = new Map(attempts.map((row) => [row.owner.id, row]))
  const { messages } = indexSession(session)
  for (const [at, m] of session.messages.entries()) {
    const info = m.caseInfo
    const ref = info?.feeClarification
    if (
      !ref?.intentId ||
      m.role !== 'user' ||
      m.turnId !== m.id ||
      messages.get(m.id) !== at ||
      info?.humanOnly ||
      info?.continuedFrom ||
      m.phoneControl
    )
      continue
    const row = byId.get(ref.intentId)
    const origin = row?.owner.messageId
    if (
      !origin ||
      !row?.owner.orderAttempt ||
      row.operation !== ref.operation ||
      row.task.input.orderId !== ref.orderId ||
      (messages.get(origin) ?? Infinity) >= at
    )
      continue
    links.set(m.id, { task: row.task, origin })
  }
  return links
}

export function useFeeLinks(session: Session, tasks: Task[]) {
  return useMemo(() => feeLinks(session, tasks), [session, tasks])
}

type Reference = {
  previous: string
  operation: NonNullable<Task['orderOperation']>
  orderId: string
  taskId: string
  sessionId: string
  messageId: string
  intentId: string
  origin: string
}
export function feeVisit(state: State, id?: string) {
  const ref = currentDraft<Reference>('task.fee')
  if (!ref || ref.taskId !== id || ref.previous !== visit()?.previous) return
  const session = state.sessions.find((s) => s.id === ref.sessionId)
  const turns = session?.messages.filter((m) => m.role === 'user') ?? []
  const query = turns.findIndex((m) => m.id === ref.messageId) + 1
  const action = turns.findIndex((m) => m.id === ref.origin) + 1
  const current = session && feeLinks(session, state.tasks).get(ref.messageId)
  const valid =
    session &&
    current &&
    current.origin === ref.origin &&
    current.task.input.orderId === ref.orderId &&
    attemptOperation(current.task) === ref.operation &&
    current.task.id === ref.taskId &&
    current.task.intentId === ref.intentId &&
    !grantRevoked(state, session, current.task.capabilityId)
  return { query, action, task: valid ? current.task : undefined, fee: true, readId: undefined }
}

const labels = { 'order.refund': '退款', 'order.address': '修改地址', 'order.cancel': '取消订单' }
export function FeeClarification({
  session,
  input,
  state,
  link,
  open,
}: {
  session: Session
  input: Message
  state: State
  link?: Link
  open: (id: string) => void
}) {
  const tr = useT()
  const button = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (currentDraft('fee.focus') !== input.id || !button.current) return
    const frame = requestAnimationFrame(() => {
      seedVisitState('fee.focus', undefined)
      button.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [input.id])
  const info = input.caseInfo?.feeClarification
  if (input.role !== 'user') return null
  const unnumbered = input.caseInfo?.feeWithoutOrder
  if (!info && unnumbered && labels[unnumbered.operation])
    return (
      <div className="order-flow" data-fee-clarification="">
        <strong>
          {tr(unnumbered.combined ? '费用及其他条件待核实' : '费用待核实')} ·{' '}
          {tr(labels[unnumbered.operation])}
        </strong>
        <span>{tr('本轮未提交新的变更。')}</span>
      </div>
    )
  if (!info || !labels[info.operation] || !info.orderId) return null
  const { orderId, operation } = info
  function locate({ task, origin }: Link) {
    const from = visit()
    const [path, params] = location.hash.split('?')
    if (/^#sessions(?:\/|$)/.test(path)) {
      const q = new URLSearchParams(params)
      q.set('message', input.id)
      navigateHash('sessions/' + encodeURIComponent(session.id) + '?' + q, true)
    } else if (path !== '#quality/' + encodeURIComponent(input.id)) return open(task.id)
    const previous = location.hash
    seedVisitState('fee.focus', input.id)
    open(task.id)
    const next = visit()
    if (from && next && next.key !== from.key && next.previous === previous)
      seedVisitState('task.fee', {
        previous,
        orderId,
        operation,
        taskId: task.id,
        sessionId: session.id,
        messageId: input.id,
        intentId: task.intentId,
        origin,
      } satisfies Reference)
  }
  return (
    <div className="order-flow" data-fee-clarification="">
      <strong>
        {tr(info.combined ? '费用及其他条件待核实' : '费用待核实')} · {tr(labels[info.operation])} ·{' '}
        {info.orderId}
      </strong>
      <span>{tr('本轮未提交新的变更。')}</span>
      {link ? (
        grantRevoked(state, session, link.task.capabilityId) ? (
          <span>{tr('授权已变更，请核对本轮回复。')}</span>
        ) : (
          <button
            ref={button}
            type="button"
            className="op-link"
            data-anchor={'fee:' + input.id}
            onClick={() => locate(link)}
          >
            {tr('查看原申请')} <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        )
      ) : (
        info.intentId && <span>{tr('无法定位原记录，请核对本轮回复。')}</span>
      )}
    </div>
  )
}
