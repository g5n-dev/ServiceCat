import { quoteTaskVisit } from './FeeQuote'
import { feeVisit } from './FeeClarification'
import { useLayoutEffect, useRef } from 'react'
import { currentDraft, navigateHash, seedVisitState, visit } from './navigation'
import { ArrowUpRight, ArrowLeft } from 'lucide-react'
import type { Intent, Session, State, Task } from '../shared'
import { useT } from './i18n'
import { grantRevoked, inquirySource, taskInquiry } from './requestEvidence'
import { Status } from './ui'

const names = {
  'order.refund': '退款进度',
  'order.cancel': '取消订单进度',
  'order.address': '改址进度',
}
const labels = {
  linked: '已读取记录',
  not_found: '未找到记录',
  address_mismatch: '地址不一致',
  unavailable: '无法查询',
  missing_order: '缺少订单号',
}
const hints = {
  not_found: '本次会话没有匹配的记录，请核对订单号或联系人工客服。',
  address_mismatch: '请与客户核对申请地址，暂时无法确认改址结果。',
  unavailable: '请联系人工客服核实办理结果。',
  missing_order: '请补充要查询的订单号。',
}
type Inquiry = Pick<Intent, 'inquiryIntentId' | 'inquiryFor' | 'inquiryResult' | 'type' | 'status'>

export function inquiryName(intent: Inquiry) {
  return intent.type === 'order.query' && intent.inquiryFor && names[intent.inquiryFor]
}

export function inquiryTaskLabel(task: Task, session: Session | undefined, tr: ReturnType<typeof useT>) {
  const item = taskInquiry(task, session)
  return item?.inquiryFor && tr(names[item.inquiryFor])
}

// Only the saved inquiry result describes what could be read in that turn.
// The current state of the linked action is intentionally not shown here.
export function InquiryStatus({ intent, fallback }: { intent: Inquiry; fallback?: string }) {
  const tr = useT()
  const result = intent.inquiryResult
  if (inquiryName(intent) && !result && !intent.inquiryIntentId && intent.status === 'completed')
    return <span className="tag orange">{tr('查询结果缺失')}</span>
  if (!inquiryName(intent) || !result || !labels[result]) return <Status value={fallback ?? intent.status} />
  return (
    <span className={'tag ' + (result === 'linked' ? 'green' : result === 'unavailable' ? 'red' : 'orange')}>
      {tr(labels[result])}
    </span>
  )
}

// A live session normally follows the latest turn. Before leaving an inquiry,
// freeze that visit at the exact question, including the selected sibling.
// The task URL remains shareable and never carries private navigation state.
type Reference = {
  readId?: string
  taskId: string
  sourceId: string
  sessionId: string
  intentId: string
  messageId: string
  previous: string
}
function follow(session: Session, intent: Intent, taskId: string, open: (id: string) => void, read?: Task) {
  const from = visit()
  const messageId = intent.messageId
  const sourceId = intent.inquiryIntentId
  if (!from || !messageId || !sourceId) return open(taskId)
  const [path, params] = location.hash.split('?')
  if (/^#sessions(?:\/|$)/.test(path)) {
    const query = new URLSearchParams(params)
    query.set('message', messageId)
    navigateHash('sessions/' + encodeURIComponent(session.id) + '?' + query, true)
    seedVisitState('inspector.focus.tab', 0)
    seedVisitState('inspector.inquiry', intent.id)
  } else if (read && taskInquiry(read, session) === intent && /^#executions(?:\/|$)/.test(path)) {
    navigateHash('executions/' + encodeURIComponent(read.id) + (params ? '?' + params : ''), true)
    seedVisitState('inspector.inquiry', intent.id)
  } else if (path !== '#quality/' + encodeURIComponent(messageId)) return open(taskId)
  const previous = location.hash
  open(taskId)
  const next = visit()
  if (next && next.key !== from.key && next.previous === previous)
    seedVisitState('task.inquiry', {
      taskId,
      readId: read?.id,
      sourceId,
      sessionId: session.id,
      intentId: intent.id,
      messageId,
      previous,
    } satisfies Reference)
}

// A visit remains bound to the action that was clicked. Reusing its ID,
// even with the same order number, must not expose a replacement action.
export function inquiryVisit(state: State, id?: string) {
  const quote = quoteTaskVisit(state, id)
  if (quote) return quote
  const fee = feeVisit(state, id)
  if (fee) return fee
  const ref = currentDraft<Reference>('task.inquiry')
  if (!ref || ref.previous !== visit()?.previous || ref.taskId !== id) return
  const session = state.sessions.find((s) => s.id === ref.sessionId)
  const intent = session?.intents.find((i) => i.id === ref.intentId && i.messageId === ref.messageId)
  const unavailable = { task: undefined, query: 0, action: 0, readId: ref.readId }
  if (!session || !intent) return unavailable
  if (ref.readId) {
    const reads = state.tasks.filter((t) => t.id === ref.readId)
    if (reads.length !== 1 || taskInquiry(reads[0], session) !== intent) return unavailable
  }
  const turns = session.messages.filter((m) => m.role === 'user')
  const query = turns.findIndex((m) => m.id === ref.messageId) + 1
  if (!query || turns.some((m, n) => n !== query - 1 && m.id === ref.messageId)) return unavailable
  const task = inquirySource(session, intent, state.tasks)
  if (!task || task.id !== ref.taskId || task.intentId !== ref.sourceId) return { ...unavailable, query }
  const source = session.intents.find((i) => i.id === task.intentId)?.messageId
  const action = turns.findIndex((m) => m.id === source) + 1
  return action && query > action ? { task, query, action, readId: ref.readId } : { ...unavailable, query }
}

export type InquiryVisit = ReturnType<typeof inquiryVisit>
export function InquiryReturn({ visitInfo: ref }: { visitInfo: InquiryVisit }) {
  const tr = useT()
  const button = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (!button.current || visit()?.top) return
    const frame = requestAnimationFrame(() => {
      const el = button.current
      if (!el) return
      el.focus({ preventScroll: true })
      if (matchMedia('(max-width:880px)').matches)
        el.closest('.op-detail')?.scrollIntoView({ block: 'start' })
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  if (!ref?.query) return null
  return (
    <div className="order-flow inquiry-return">
      {!!ref.task && !!ref.action && (
        <span>
          {tr(
            'quote' in ref
              ? '第 {query} 轮申请引用了第 {action} 轮报价。此处显示申请当前状态。'
              : 'fee' in ref
                ? '第 {query} 轮费用澄清关联第 {action} 轮申请。此处显示申请当前状态。'
                : '第 {query} 轮查询引用了第 {action} 轮操作。此处显示操作当前状态。',
          )
            .replace('{query}', String(ref.query))
            .replace('{action}', String(ref.action))}
        </span>
      )}
      <button type="button" ref={button} className="op-link" onClick={() => history.back()}>
        <ArrowLeft size={13} aria-hidden="true" />
        {tr(
          'quote' in ref
            ? '返回申请轮次'
            : 'fee' in ref
              ? '返回费用澄清'
              : ref.readId
                ? '返回查询任务'
                : '返回查询轮次',
        )}
      </button>
    </div>
  )
}

export function OrderInquiry({
  session,
  intent,
  read,
  state,
  open,
}: {
  session: Session
  intent: Intent
  read?: Task
  state: State
  open: (id: string) => void
}) {
  const tr = useT()
  const ref = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (currentDraft('inspector.inquiry') !== intent.id || !ref.current) return
    const frame = requestAnimationFrame(() => ref.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [intent.id])
  const subject = inquiryName(intent)
  if (!subject) return null
  const result = intent.inquiryResult
  const task = inquirySource(session, intent, state.tasks)
  const revoked =
    task && (grantRevoked(state, session, 'order.query') || grantRevoked(state, session, task.capabilityId))
  const id = !revoked && task?.id
  const pending = !result && ['waiting_approval', 'executing'].includes(intent.status)
  const missing = !result && !intent.inquiryIntentId && intent.status === 'completed'
  if (!result && !task && !pending && !missing) return null
  return (
    <div
      className="order-flow"
      data-inquiry={missing ? 'missing' : pending ? 'pending' : (result ?? 'linked')}
    >
      <strong>
        {tr(subject)}
        {typeof intent.inquiryOrdinal === 'number' &&
          (result !== 'linked' || task !== undefined) &&
          Number.isSafeInteger(intent.inquiryOrdinal) &&
          intent.inquiryOrdinal > 0 &&
          ' · ' + tr('第 {n} 笔申请').replace('{n}', String(intent.inquiryOrdinal))}
        {intent.entities.orderId && ' · ' + intent.entities.orderId}
      </strong>
      {missing && <span>{tr('未保留有效的查询结果，请重新查询。')}</span>}
      {pending && <span>{tr('仅查询本次会话中的操作记录，不会修改订单。')}</span>}
      {revoked ? (
        <span>{tr('授权已变更，请核对本轮回复。')}</span>
      ) : id ? (
        <button
          type="button"
          className="op-link"
          ref={ref}
          data-anchor={'inquiry:' + intent.id}
          onClick={() => follow(session, intent, id, open, read)}
        >
          {tr('查看引用的订单操作')} <ArrowUpRight size={13} aria-hidden="true" />
        </button>
      ) : (
        result && <span>{tr(result === 'linked' ? '无法定位原记录，请核对本轮回复。' : hints[result])}</span>
      )}
    </div>
  )
}
