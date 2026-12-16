import { useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import type { Task } from '../shared'
import { useT } from './i18n'
import { Modal, api, toast } from './ui'
import './receipt-review.css'

const actions = {
  receipt: {
    title: '登记端侧回执',
    submit: '登记并拦截',
    done: '已登记端侧回执，等待人工审核',
    hint: '请仅在本人已核实端侧执行完成后登记。登记后将等待人工审核，后台不会再次执行，也不会自动回滚。',
  },
  accept: {
    title: '确认端侧结果',
    submit: '确认审核通过',
    done: '端侧结果已通过审核',
    hint: '请核对回执与用户原话。审核通过后，后台不会再次执行该动作。',
  },
  reject: {
    title: '标记异常',
    submit: '确认异常并停止',
    done: '已标记异常并停止任务',
    hint: '标记异常将停止任务。端侧已执行的动作不会自动回滚，请在业务系统中核实处理。',
  },
}

function localNow() {
  const now = new Date()
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19)
}
function display(time: number) {
  return new Date(time).toLocaleString(document.documentElement.lang || 'zh-CN', { hour12: false })
}

export function ReceiptReview({
  task,
  mode,
  close,
}: {
  task: Task
  mode: 'receipt' | 'accept' | 'reject'
  close: () => void
}) {
  const tr = useT()
  const registering = mode === 'receipt'
  const action = actions[mode]
  const { receipt } = task
  const fingerprint = JSON.stringify([mode, task.id, task.updatedAt, task.status, receipt])
  const [opened] = useState(fingerprint)
  const [id, setId] = useState('')
  const [time, setTime] = useState(localNow)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const changed =
    opened !== fingerprint ||
    task.status !== 'waiting_approval' ||
    !!task.sandbox ||
    !!task.approvedAt ||
    task.attempts !== 0 ||
    (registering ? !!receipt : !receipt || !!receipt.review)
  const validId = /^[A-Za-z0-9._:-]{1,128}$/.test(id)
  const validNote = note.trim().length > 0 && note.trim().length <= 500

  async function submit() {
    if (busy || changed) return
    const executedAt = new Date(time).getTime()
    if (registering && !validId) return setError('请核对回执编号。')
    if (registering && (!Number.isSafeInteger(executedAt) || executedAt <= 0 || executedAt > Date.now()))
      return setError('执行时间无效或晚于当前时间。')
    if (!registering && !validNote) return setError('请输入 1–500 个字符。')
    setBusy(true)
    setError('')
    try {
      await api(
        '/tasks/' + encodeURIComponent(task.id) + '/' + mode,
        registering
          ? { receiptId: id, executedAt }
          : { receiptId: receipt?.receiptId, withdrawalAt: receipt?.withdrawalAt, note: note.trim() },
      )
      toast(tr(action.done))
      close()
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败')
      setBusy(false)
    }
  }

  return (
    <Modal title={tr(action.title)} onClose={() => !busy && close()}>
      <form
        className="form receipt-review"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <p>{tr(action.hint)}</p>
        {receipt?.withdrawalAt && (
          <p className="op-warning" role="status">
            {tr('客户已请求撤回，请先核实端侧结果。')} {display(receipt.withdrawalAt)}
          </p>
        )}
        <dl>
          <dt>{tr('任务 ID')}</dt>
          <dd>
            <code>{task.id}</code> · {task.capabilityId}
          </dd>
          {typeof task.input.orderId === 'string' && (
            <>
              <dt>{tr('订单号')}</dt>
              <dd>{task.input.orderId}</dd>
            </>
          )}
          <dt>{tr('用户原话')}</dt>
          <dd className="receipt-message">{typeof task.input.text === 'string' ? task.input.text : '—'}</dd>
          {receipt && (
            <>
              <dt>{tr('回执编号')}</dt>
              <dd>
                <code>{receipt.receiptId}</code>
              </dd>
              <dt>{tr('回执来源')}</dt>
              <dd>{tr(receipt.source === 'admin' ? '管理员登记' : '端侧上报')}</dd>
              <dt>{tr('执行时间')}</dt>
              <dd>{display(receipt.executedAt)}</dd>
              <dt>{tr('登记时间')}</dt>
              <dd>{display(receipt.reportedAt)}</dd>
            </>
          )}
        </dl>
        {registering ? (
          <>
            <div className="field">
              <label className="field">
                {tr('回执编号')}
                <input
                  data-initial-focus
                  required
                  disabled={changed || busy}
                  autoComplete="off"
                  pattern={'[A-Za-z0-9._:\\-]{1,128}'}
                  maxLength={128}
                  value={id}
                  onChange={(e) => setId(e.target.value)}
                />
              </label>
              <small>{tr('可用 1–128 个英文字母、数字、点、下划线、冒号或短横线。')}</small>
            </div>
            <label className="field">
              {tr('执行时间')}
              <input
                type="datetime-local"
                required
                step={1}
                max={localNow()}
                disabled={changed || busy}
                value={time}
                onChange={(e) => setTime(e.target.value)}
              />
            </label>
          </>
        ) : (
          <div className="field">
            <label className="field">
              {tr('审核意见')}
              <textarea
                data-initial-focus
                required
                rows={3}
                maxLength={500}
                value={note}
                disabled={changed || busy}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
            <small>{tr('请输入 1–500 个字符。')}</small>
          </div>
        )}
        {changed && !busy && <p role="alert">{tr('任务状态或回执已变化，请关闭后重新核对。')}</p>}
        {error && <p role="alert">{tr(error)}</p>}
        <div className="foot">
          <button type="button" className="btn" disabled={busy} onClick={close}>
            {tr('返回')}
          </button>
          <button
            className={'btn ' + (mode === 'reject' ? 'danger' : 'primary')}
            disabled={changed || busy || (registering ? !validId || !time : !validNote)}
          >
            {busy && <LoaderCircle size={14} className="spin" />}
            {tr(action.submit)}
          </button>
        </div>
      </form>
    </Modal>
  )
}
