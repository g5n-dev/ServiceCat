import { WithdrawalNotice } from './WithdrawalNotice'
import { orderOperations as operations } from './OrderFlowOutcome'
import { useContext, useState } from 'react'
import { ArrowUpRight, LoaderCircle, SearchCheck } from 'lucide-react'
import type { Session, Task } from '../shared'
import { ApprovalRequest } from './ApprovalRequest'
import type { RequestSource } from './requestEvidence'
import { Language, useT } from './i18n'
import { Modal, api, ApiError, toast, format } from './ui'
import './receipt-review.css'

const results = { executed: '已执行', not_executed: '未执行' }
type Outcome = keyof typeof results

export function canReviewOrder(task: Task) {
  return (
    task.status === 'uncertain' &&
    !task.sandbox &&
    !task.receipt &&
    task.attempts > 0 &&
    !task.reconciliation &&
    !!task.orderOperation &&
    Object.hasOwn(operations, task.orderOperation) &&
    typeof task.input.orderId === 'string' &&
    !!task.input.orderId
  )
}

type Props = {
  task: Task
  session?: Session
  source: RequestSource
  admin: boolean
  pin: () => void
  locate: (messageId: string) => void
}

// Keep the original request visible if another administrator resolves it
// while the review is open. Never post a note against a newer version.
function ReconcileDialog({
  task: current,
  session,
  source,
  close,
}: {
  task: Task
  session?: Session
  source: RequestSource
  close: (saved?: boolean) => void
}) {
  const tr = useT()
  const [{ task, request }] = useState(() => ({ task: current, request: source }))
  const [outcome, choose] = useState<Outcome>()
  const [note, edit] = useState('')
  const [busy, wait] = useState(false)
  const [error, warn] = useState('')
  const [conflict, lock] = useState(false)
  const [unconfirmed, checkFirst] = useState(false)
  // Staff-chat evidence can change without changing the warehouse attempt.
  // A resolution records what happened externally, never a fresh approval.
  const humanChanged =
    !!(task.withdrawalChoice?.human || current.withdrawalChoice?.human) &&
    (task.withdrawalChoiceVersion !== current.withdrawalChoiceVersion ||
      task.withdrawalChoice?.messageId !== current.withdrawalChoice?.messageId ||
      task.withdrawalChoice?.human !== current.withdrawalChoice?.human)
  const withdrawalChanged =
    task.withdrawalRequest?.messageId !== current.withdrawalRequest?.messageId ||
    task.withdrawalRequest?.at !== current.withdrawalRequest?.at
  const changed =
    conflict ||
    humanChanged ||
    (!!current.withdrawalChoice?.human && !current.withdrawalChoiceVersion) ||
    !canReviewOrder(current) ||
    task.id !== current.id ||
    task.updatedAt !== current.updatedAt ||
    withdrawalChanged ||
    task.orderOperation !== current.orderOperation ||
    task.input.orderId !== current.input.orderId
  const disabled = busy || changed || unconfirmed
  const ready = !!outcome && !!note.trim() && note.length <= 500 && !disabled
  async function submit() {
    if (!ready) return
    wait(true)
    warn('')
    try {
      await api(
        '/tasks/' + encodeURIComponent(task.id) + '/reconcile',
        {
          updatedAt: task.updatedAt,
          ...(task.withdrawalChoice?.human && { withdrawalChoiceId: task.withdrawalChoiceVersion }),
          orderId: task.input.orderId,
          outcome,
          note: note.trim(),
        },
        'POST',
        AbortSignal.timeout(15000),
      )
      toast(tr('核实结果已记录'))
      close(true)
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) lock(true)
      else if (e instanceof ApiError) warn(e.message)
      else {
        checkFirst(true)
        warn('未收到核实回执，请先刷新任务查看最新结果。')
      }
      wait(false)
    }
  }
  return (
    <Modal title={tr('核实订单结果')} onClose={() => !busy && close()}>
      <form
        className="form receipt-review"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <WithdrawalNotice task={current} session={session} />
        <dl>
          <dt>{tr('操作名称')}</dt>
          <dd>
            <b>{tr(operations[task.orderOperation!])}</b> · {task.capabilityId}
          </dd>
          <ApprovalRequest task={task} source={request} />
          <dt>{tr('任务 ID')}</dt>
          <dd>
            <code>{task.id}</code>
          </dd>
          {task.error && (
            <>
              <dt>{tr('待核实原因')}</dt>
              <dd>{tr(task.error)}</dd>
            </>
          )}
        </dl>
        <fieldset className="order-review-choice" disabled={disabled}>
          <legend>{tr('业务系统中的实际结果')}</legend>
          {(['executed', 'not_executed'] as const).map((value) => (
            <label key={value}>
              <input
                type="radio"
                name="outcome"
                value={value}
                required
                checked={outcome === value}
                onChange={() => choose(value)}
              />
              {tr(results[value])}
            </label>
          ))}
        </fieldset>
        <label className="field">
          {tr('核实依据')}
          <textarea
            rows={2}
            maxLength={500}
            required
            value={note}
            disabled={disabled}
            placeholder={tr('填写业务流水号等核实依据，勿含敏感信息。')}
            onChange={(e) => edit(e.target.value)}
          />
        </label>
        <p>{tr('客户会收到核实结果，不含依据。系统不会重发请求或恢复后续任务。')}</p>
        {changed && !busy && (
          <p role="alert">
            {tr(
              humanChanged && canReviewOrder(current)
                ? '人工接待记录已更新。请关闭窗口，核对客户最新消息后重新核实。'
                : withdrawalChanged && current.withdrawalRequest && canReviewOrder(current)
                  ? '撤回请求已更新。请关闭窗口，核对撤回原话后重新核实。'
                  : '回执或任务状态已变化，请刷新后核实。',
            )}
          </p>
        )}
        {error && !changed && <p role="alert">{tr(error)}</p>}
        <div className="foot">
          <button type="button" className="btn" disabled={busy} onClick={() => close()}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={!ready}>
            {busy && <LoaderCircle size={14} className="spin" />}
            {tr(!outcome ? '确认核实结果' : outcome === 'executed' ? '确认已执行' : '确认未执行')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

export function OrderReconciliation({ task, session, source, admin, pin, locate }: Props) {
  const tr = useT()
  const language = useContext(Language)
  const [open, show] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const result = task.reconciliation
  const pending = canReviewOrder(task)
  if (!pending && !result && !open) return null
  const origin = source && (
    <button
      className="op-link"
      data-withdrawal-message={source.current.messageId}
      onClick={() => locate(source.current.messageId)}
    >
      {tr('定位原话')}
      <ArrowUpRight size={13} />
    </button>
  )
  return (
    <>
      {pending && (
        <div className="op-warning order-review" role="status">
          <strong>
            {tr(operations[task.orderOperation!])} · {String(task.input.orderId)}
          </strong>
          {task.error && <span>{tr(task.error)}</span>}
          <span>{tr('请在业务系统核对原订单和操作，勿重复提交。')}</span>
          <div>
            {admin ? (
              <button
                className="btn sm"
                type="button"
                disabled={submitted}
                onClick={() => {
                  pin()
                  show(true)
                }}
              >
                <SearchCheck size={15} /> {tr(submitted ? '核实结果已记录' : '核实订单结果')}
              </button>
            ) : (
              <span>{tr('由管理员记录核实结果')}</span>
            )}
            {origin}
          </div>
        </div>
      )}
      {result && (
        <dl className="op-facts order-reviewed">
          <dt>{tr('人工核实')}</dt>
          <dd>
            <b>{tr(results[result.outcome])}</b> · {String(task.input.orderId)}
          </dd>
          <dt>{tr('核实人')}</dt>
          <dd>
            {result.reviewer} · {format(result.reviewedAt, language)}
          </dd>
          {result.note && (
            <>
              <dt>{tr('核实依据')}</dt>
              <dd>{result.note}</dd>
            </>
          )}
          <dt>{tr('待核实原因')}</dt>
          <dd>{tr(result.reason)}</dd>
          {origin && (
            <>
              <dt>{tr('原申请')}</dt>
              <dd>{origin}</dd>
            </>
          )}
        </dl>
      )}
      {admin && open && (
        <ReconcileDialog
          task={task}
          session={session}
          source={source}
          close={(saved) => {
            if (saved) setSubmitted(true)
            show(false)
          }}
        />
      )}
    </>
  )
}
