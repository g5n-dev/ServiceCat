import { useContext, useLayoutEffect, type RefObject } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { Session, Task } from '../shared'
import { Language, useT } from './i18n'
import { openApprovalMessage, takeApprovalFocus } from './navigation'
import {
  pausedBeforeReview,
  refundBlocked,
  refundBlockSource,
  retainedEvidence,
  withdrawalEvidence,
} from './requestEvidence'
import { attemptOperation } from '../receiptHistory'
import { orderOperations } from './OrderFlowOutcome'
import { format } from './ui'
import './receipt-review.css'

// Approval is a historical decision. A delayed job may never be attempted.
const unstarted = {
  review: { label: '已暂停 · 恢复后需审批', note: '恢复后需先审批，当前任务尚未执行。' },
  queued: { label: '已批准 · 排队中', note: '审批已通过，任务正在排队，尚未执行。' },
  paused: { label: '已批准 · 已暂停', note: '审批已通过，任务已暂停，尚未执行。' },
  cancelled: { label: '批准后已取消 · 未执行', note: '审批通过后，任务在执行前已取消。' },
}
export function beforeExecution(task: Task) {
  if (pausedBeforeReview(task)) return unstarted.review
  if (task.receipt || task.sandbox || task.attempts !== 0 || typeof task.approvedAt !== 'number') return
  const { status } = task
  if (status === 'queued' || status === 'paused' || status === 'cancelled') return unstarted[status]
}

// A customer request is evidence of intent, never a receipt from the warehouse.
function withdrawalNote(task: Task) {
  if (task.sandbox || task.receipt) return
  if (task.reconciliation?.humanWithdrawal)
    return task.reconciliation.outcome === 'executed'
      ? '经人工核实，外部操作已执行。'
      : '经人工核实，外部操作未执行。'
  if (task.withdrawalChoice?.human) {
    if (task.status === 'uncertain' || task.status === 'running')
      return '客户在人工接待时提到撤回。操作已提交，撤回未确认，请在业务系统核实实际结果。'
    return '客户在人工接待时提到撤回，系统未自动取消。请核对业务、订单和后续对话。'
  }
  if (!task.withdrawalRequest && task.withdrawalChoice?.unrecognized)
    return '历史对话中有一条撤回回复未被识别。原申请仍有效，请核对客户后续回复。'
  if (!task.withdrawalRequest)
    return task.withdrawalChoice ? '客户尚未指明要撤回哪笔申请。原申请仍有效，请先核对。' : undefined
  if (task.status === 'cancelled' && !task.attempts) return '此任务已取消，未执行。'
  if (task.reconciliation?.outcome === 'not_executed') return '经人工核实，外部操作未执行。'
  if (task.status === 'completed') return '操作已执行，撤回请求不会自动回滚结果。'
  if (task.status === 'failed') return '任务失败。请核实处理记录，勿按原申请重试。'
  if (task.status === 'running') return '正在处理，尚不能确认撤回是否生效。'
  return '请核实实际处理结果，勿按原申请重复办理。'
}

// The source application and the two withdrawal channels return to the
// same pinned task, but never to each other's buttons.
export function useReviewOrigin(task: Task, pin: () => void, box: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => {
      const el = box.current
      if (!el) return
      const ref = takeApprovalFocus(task, 'detail')
      if (!ref) return
      const buttons = Array.from(el.querySelectorAll('button'))
      const target =
        ref.kind === 'session'
          ? buttons.find((b) => b.dataset.sessionMessage === ref.messageId)
          : (buttons.find((b) => b.dataset.withdrawalMessage === ref.messageId) ??
            el.querySelector<HTMLElement>('.withdrawal-note'))
      target?.focus({ preventScroll: true })
      target?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [task.id, box])
  return (messageId: string) => {
    pin()
    openApprovalMessage(task, messageId, 'withdrawal')
  }
}

type Props = { task: Task; session?: Session; open?: (id: string) => void; inactive?: boolean }
export function WithdrawalNotice({ task, session, open, inactive }: Props) {
  const tr = useT()
  const language = useContext(Language)
  const blocked = refundBlocked(task)
  const note = withdrawalNote(task)
  const archive = task.reconciliation?.humanWithdrawal
  const human = archive ?? (task.withdrawalChoice?.human ? task.withdrawalChoice : undefined)
  const ref = human ?? task.withdrawalRequest ?? task.withdrawalChoice
  const kept = retainedEvidence(task, session)
  if ((!note || !ref) && !kept && !blocked) return null
  const operation = attemptOperation(task)
  const { current, request, previous, answer, later, issue } = withdrawalEvidence(task, session)
  const pending = !task.withdrawalRequest
  const locate = (messageId: string, label: string) => (
    <button
      type="button"
      className="op-link"
      data-withdrawal-message={messageId}
      onClick={() => open?.(messageId)}
    >
      {tr(label)} <ArrowUpRight size={13} aria-hidden="true" />
    </button>
  )
  if (blocked) {
    const source = refundBlockSource(task, session)
    return (
      <div className="op-warning withdrawal-note" data-refund-blocked role="status" tabIndex={-1}>
        <strong>
          {tr('客户要求撤回退款')} · {String(task.input.orderId)}
        </strong>
        <span>{tr('原申请不会执行，待办尚未取消。')}</span>
        {source ? (
          <bdi className="withdrawal-answer">{source.text}</bdi>
        ) : (
          <span>{tr('无法定位撤回消息，请核对来源会话。')}</span>
        )}
        {human && current && (
          <span>
            {tr('人工接待原话')} · <bdi className="withdrawal-answer">{current.text}</bdi>
          </span>
        )}
        {issue && <span>{tr(issue)}</span>}
        {open && (
          <div className="withdrawal-links">
            {source && locate(source.id, '查看撤回原话')}
            {human && current && locate(current.id, '查看人工接待原话')}
            {later && later.id !== task.refundWithdrawalSource?.messageId && locate(later.id, '查看后续消息')}
            {answer && locate(answer.id, '查看补号原话')}
            {previous && locate(previous.id, '查看澄清原话')}
          </div>
        )}
        {source && <time>{format(source.createdAt, language)}</time>}
      </div>
    )
  }
  if (kept && operation)
    return (
      <div className="op-warning withdrawal-note" data-retained role="status" tabIndex={-1}>
        <strong>
          {tr('客户确认保留')} · {tr(orderOperations[operation])} · {String(task.input.orderId)}
        </strong>
        <span>
          {tr(pausedBeforeReview(task) ? unstarted.review.note : '原申请仍需审批，本次没有重新提交。')}
        </span>
        <bdi className="withdrawal-answer">{kept.current.text}</bdi>
        {open && (
          <div className="withdrawal-links">
            {locate(kept.current.id, '查看保留原话')}
            {locate(kept.previous.id, '查看人工接待原话')}
          </div>
        )}
        <time>{format(kept.current.createdAt, language)}</time>
      </div>
    )
  if (!note || !ref) return null
  return (
    <div
      className="op-warning withdrawal-note"
      data-reviewed={archive ? true : undefined}
      role="status"
      tabIndex={-1}
    >
      {inactive && <span>{tr('任务状态已变化，当前操作已失效。')}</span>}
      <strong>
        {tr(archive ? '核实时的客户异议' : pending ? '撤回待确认' : '客户已请求撤回')} ·{' '}
        {task.withdrawalRequest && task.status === 'cancelled' && operation && (
          <>{tr(orderOperations[operation])} · </>
        )}
        {String(task.input.orderId ?? '')}
      </strong>
      <span>{tr(note)}</span>
      {human && current && <bdi className="withdrawal-answer">{current.text}</bdi>}
      {request && (
        <span>
          {tr('发给 AI 的原话')} · <bdi className="withdrawal-answer">{request.text}</bdi>
        </span>
      )}
      {answer && (
        <span>
          {human && <>{tr('此前补号')} · </>}
          <bdi className="withdrawal-answer">{answer.text}</bdi>
        </span>
      )}
      {issue && <span>{tr(issue)}</span>}
      {later && !archive && <span>{tr('客户随后又发了消息，请一并核对。')}</span>}
      {open && (
        <div className="withdrawal-links">
          {human && current && locate(current.id, '查看人工接待原话')}
          {request && locate(request.id, '查看发给 AI 的原话')}
          {later && locate(later.id, archive ? '查看核实时的后续消息' : '查看后续消息')}
          {answer && locate(answer.id, '查看补号原话')}
          {previous && locate(previous.id, '查看澄清原话')}
          {!human && current && locate(current.id, pending ? '查看澄清原话' : '查看撤回原话')}
          {!current && !issue && (
            <span>
              {tr(pending ? '无法定位澄清消息，请核对来源会话。' : '无法定位撤回消息，请核对来源会话。')}
            </span>
          )}
        </div>
      )}
      {Number.isFinite(ref.at) && <time>{format((!human && answer?.createdAt) || ref.at, language)}</time>}
    </div>
  )
}
