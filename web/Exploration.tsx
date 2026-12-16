import { useEffect, useState } from 'react'
import { FlaskConical, LoaderCircle } from 'lucide-react'
import type { ExplorationConfig, ExplorationResult, ExplorationView } from '../exploration'
import type { State, Task } from '../shared'
import type { ModelConfig } from '../models'
import { useT } from './i18n'
import { formatCount } from './tokenText'
import { api, format, Modal, toast } from './ui'
import './exploration.css'

const path = '/exploration'
const message = (error: unknown) => (error instanceof Error ? error.message : '请求失败，请重试')

export function ExplorationSettings({
  models,
  close,
  saved,
}: {
  models: ModelConfig[]
  close: () => void
  saved: () => void
}) {
  const tr = useT()
  const [draft, setDraft] = useState<ExplorationConfig>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, refresh] = useState(0)
  const options = models.filter((m) => m.kind === 'chat')
  const missing = draft?.modelId && !options.some((m) => m.id === draft.modelId)
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    setDraft(undefined)
    api<ExplorationConfig>(path, undefined, 'GET', controller.signal)
      .then(setDraft)
      .catch((err) => {
        if (!controller.signal.aborted) setError(message(err))
      })
    return () => controller.abort()
  }, [reload])

  async function save() {
    if (!draft || busy) return
    const { enabled, modelId, dailyLimit, revision } = draft
    setBusy(true)
    setError('')
    try {
      await api<ExplorationConfig>(path, { enabled, modelId, dailyLimit, revision })
      saved()
      close()
      toast(tr('沙箱探索设置已保存'))
    } catch (err) {
      setError(message(err))
      setBusy(false)
    }
  }
  return (
    <Modal title={tr('沙箱探索')} onClose={() => !busy && close()}>
      <form
        className="form exploration-settings"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        {draft ? (
          <>
            <div className="field">
              <label className="row">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  disabled={busy}
                  onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
                />
                <strong>{tr('自动探索新待审批任务')}</strong>
              </label>
              <p>{tr('默认关闭。仅处理新进入待审批的非沙盒任务。已有任务可手动探索。')}</p>
            </div>
            <label className="field">
              {tr('探索模型')}
              <select
                value={draft.modelId}
                disabled={busy}
                required={draft.enabled}
                onChange={(e) => setDraft({ ...draft, modelId: e.target.value })}
              >
                <option value="">{tr('未选择聊天模型')}</option>
                {missing && (
                  <option value={draft.modelId} disabled>
                    {tr('模型已移除，请重新选择')}
                  </option>
                )}
                {options.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {m.model}
                  </option>
                ))}
              </select>
            </label>
            {!options.length && <p>{tr('请先在模型管理中添加聊天模型。')}</p>}
            <div className="field">
              <label className="field">
                {tr('每日调用上限')}
                <input
                  type="number"
                  required
                  min={1}
                  max={100}
                  step={1}
                  value={draft.dailyLimit || ''}
                  disabled={busy}
                  onChange={(e) => setDraft({ ...draft, dailyLimit: Number(e.target.value) })}
                />
              </label>
              <p>
                {tr('今日已用')} {draft.used} {tr('次')} ·{' '}
                {tr('自动和手动共用，每日 1–100 次，UTC 00:00 重置。')}
              </p>
            </div>
            <div className="exploration-note">
              <strong>{tr('只读推演，每次最多输出 512 个 Token。')}</strong>
              <p>
                {tr(
                  '仅发送审核阶段、动作类别、风险等级、前后任务数、检查类型与状态、已知订单状态。不会发送订单号、用户原话、地址、接口地址或凭据。',
                )}
              </p>
              <p>{tr('模型建议仅供人工复核，不能批准、取消或执行任务。')}</p>
            </div>
          </>
        ) : (
          !error && <p role="status">{tr('正在加载探索设置…')}</p>
        )}
        {error && (
          <div role="alert">
            <p className="op-error">{tr(error)}</p>
            <button className="op-link" type="button" onClick={() => refresh((n) => n + 1)}>
              {tr('重新加载')}
            </button>
          </div>
        )}
        <div className="foot">
          <button className="btn" type="button" disabled={busy} onClick={close}>
            {tr('取消')}
          </button>
          <button
            className="btn primary"
            disabled={!draft || busy || !!missing || (draft.enabled && !draft.modelId)}
          >
            {busy && <LoaderCircle size={14} className="spin" />}
            {tr('保存设置')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

const kind = { binding: '参数绑定', order: '订单副本', external: '外部请求', plan: '执行计划' }
const status = { pass: '通过', blocked: '已拦截', unknown: '未验证' }
const advice = { review: '建议人工复核', clarify: '建议补充信息', decline: '建议拒绝' }
function Evidence({ result }: { result: ExplorationResult }) {
  const tr = useT()
  const { checks, findings, usage } = result
  return (
    <>
      <p className="exploration-meta">
        {tr(result.source === 'auto' ? '自动探索' : '手动探索')} · {result.model} · {format(result.at)}
        {usage?.total != null && <span> · {formatCount(usage, 'total')} Token</span>}
      </p>
      {result.status === 'failed' && <strong className="danger">{tr('探索失败')}</strong>}
      {result.status === 'expired' && <strong>{tr('探索结果已失效')}</strong>}
      {result.reason && <p>{tr(result.reason)}</p>}
      {checks.length > 0 && (
        <div className="exploration-checks">
          <strong>{tr('沙箱检查')}</strong>
          {checks.map((check, index) => (
            <div key={index}>
              <span
                className={
                  'tag ' + (check.status === 'pass' ? 'green' : check.status === 'blocked' ? 'orange' : '')
                }
              >
                {tr(status[check.status])}
              </span>
              <span>
                {tr(kind[check.kind])} · {tr(check.detail)}
              </span>
            </div>
          ))}
        </div>
      )}
      {result.status === 'ready' && findings && (
        <div className="exploration-findings">
          <strong>
            {tr('模型建议')} · {tr(advice[findings.advice])}
          </strong>
          <p>{findings.rationale}</p>
          {findings.steps.length > 0 && (
            <>
              <strong>{tr('建议步骤')}</strong>
              <ol>
                {findings.steps.map((step, index) => (
                  <li key={index}>{step}</li>
                ))}
              </ol>
            </>
          )}
        </div>
      )}
    </>
  )
}

// A workspace patch can include unrelated sessions and model calls. Refresh only
// for this task's evidence or a change to its simulation inputs and settings.
const modelChanges = new Set([
  'model.created',
  'model.updated',
  'model.deleted',
  'model.activated',
  'model.deactivated',
])
export function explorationKey(state: State, task: Task, version: number) {
  const pending = task.status === 'waiting_approval'
  const latest = state.events.findLast((event) => {
    if (event.type === 'exploration.started' || event.type === 'exploration.finished')
      return event.data.taskId === task.id || event.taskId === task.id
    if (!pending) return false
    if (event.type === 'exploration.configured' || modelChanges.has(event.type)) return true
    return (
      event.type.startsWith('config.') &&
      /^config\.(agents|rules|flows|capabilities|connections|policy|version)\./.test(event.type)
    )
  })
  const order = pending && state.orders?.find((o) => o.id === task.input.orderId)?.status
  return JSON.stringify([
    task.id,
    task.receipt?.reportedAt,
    task.receipt?.withdrawalAt,
    pending,
    version,
    latest?.id,
    order,
    pending && state.policyRevision,
  ])
}

export function ExplorationCard({
  taskId,
  pending,
  models,
  configure,
  pin,
}: {
  taskId: string
  pending: boolean
  models: ModelConfig[]
  configure: () => void
  pin: () => void
}) {
  const tr = useT()
  const url = path + '/' + encodeURIComponent(taskId)
  const [result, setResult] = useState<ExplorationResult | null>(null)
  const [config, setConfig] = useState<ExplorationConfig>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, refresh] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: number | undefined
    async function read() {
      try {
        const data = await api<ExplorationView>(url, undefined, 'GET', signal)
        if (signal.aborted) return
        setResult(data.result)
        if (data.result?.status === 'running') {
          timer = window.setTimeout(read, 1000)
        } else if (pending && data.result?.status !== 'ready') {
          setConfig(await api<ExplorationConfig>(path, undefined, 'GET', signal))
        }
      } catch (err) {
        if (!signal.aborted) setError(message(err))
      }
    }
    void read()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [url, pending, reload])

  function retryRead() {
    setConfig(undefined)
    setError('')
    refresh((n) => n + 1)
  }
  async function run() {
    pin()
    setBusy(true)
    try {
      const next = await api<ExplorationView>(url, {})
      setResult(next.result)
      if (next.result?.status !== 'ready') retryRead()
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }
  if (!pending && !result && !error) return null
  const model = models.find((m) => m.kind === 'chat' && m.id === config?.modelId)
  const running = busy || result?.status === 'running'
  return (
    <section className="exploration-card" aria-label={tr('沙箱探索')}>
      <header>
        <h3>
          <FlaskConical size={15} />
          {tr('沙箱探索')}
        </h3>
        <span className="tag">{tr('只读推演')}</span>
      </header>
      <p>{tr('模型建议仅供人工复核，不能批准、取消或执行任务。')}</p>
      {result && !busy && <Evidence result={result} />}
      {error ? (
        <>
          <p role="alert" className="danger">
            {tr(error)}
          </p>
          <button className="op-link" onClick={retryRead}>
            {tr('重新加载')}
          </button>
        </>
      ) : running ? (
        <p className="row" role="status">
          <LoaderCircle size={14} className="spin" />
          {tr('正在探索…')}
        </p>
      ) : (
        pending &&
        result?.status !== 'ready' &&
        (config ? (
          <>
            {model ? (
              <p>
                {model.name} · {tr('今日已用')} {config.used} / {config.dailyLimit} (UTC)
              </p>
            ) : (
              <p>{tr('请先选择探索模型。')}</p>
            )}
            {config.used >= config.dailyLimit && <p>{tr('已达每日探索上限')}</p>}
            <footer>
              <button className="btn sm" disabled={!model || config.used >= config.dailyLimit} onClick={run}>
                {tr(result ? '重新探索' : '立即探索')}
              </button>
              <button
                className="op-link"
                onClick={() => {
                  pin()
                  configure()
                }}
              >
                {tr('探索设置')}
              </button>
              {config.used >= config.dailyLimit && (
                <button className="op-link" onClick={retryRead}>
                  {tr('重新加载')}
                </button>
              )}
            </footer>
          </>
        ) : (
          <p role="status">{tr('正在加载探索设置…')}</p>
        ))
      )}
    </section>
  )
}
