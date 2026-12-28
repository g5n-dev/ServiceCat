import { RangeInput } from './RangeInput'
import { useT } from './i18n'
import { seedVisitState, useVisitState } from './navigation'
import { type ReactNode } from 'react'
import {
  ArrowUpRight,
  CloudUpload,
  Fingerprint,
  FlaskConical,
  History,
  LockKeyhole,
  Network,
  ShieldCheck,
  Undo2,
} from 'lucide-react'
import type { Policy } from '../shared.ts'
import { api, toast } from './ui'
import { Toggle, useMutation, type StudioProps } from './StudioControls'
import './studio.css'

function PolicyRow({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <div className="st-policy-row">
      <div>
        <b>{title}</b>
        <p className="st-muted">{hint}</p>
      </div>
      {children}
    </div>
  )
}

export default function Policies({ state, go }: StudioProps) {
  const gated = !!state.release?.config.enabled
  const tr = useT()

  const [draft, setDraft] = useVisitState<Policy | undefined>('policy', undefined)
  const [base, setBase] = useVisitState<Policy | undefined>('policy.previous', undefined)
  const { run, busy, alert, setError } = useMutation()
  const values = draft || state.policy
  const update = (data: Partial<Policy>) => {
    if (!base) setBase(state.policy)
    setDraft({ ...values, ...data })
  }
  function reset() {
    setDraft(undefined)
    setBase(undefined)
    setError('')
  }
  const dirty = JSON.stringify(values) !== JSON.stringify(state.policy)
  return (
    <form
      className="page st"
      onSubmit={(e) => {
        e.preventDefault()
        run(async () => {
          if (gated) {
            go('quality', undefined, 'policy')
            seedVisitState('quality.candidate', values)
            return
          }
          await api('/policy', { ...values, previous: base ?? state.policy })
          toast('策略已生效')
          reset()
        })
      }}
    >
      <header className="page-head">
        <div>
          <h1>{tr('运行策略')}</h1>
          <p>
            {tr(
              gated
                ? '上线门禁已启用。将修改带入对比评测，通过门禁后再上线。'
                : '调整意图判定、交互和任务执行规则。发布后即时生效。',
            )}
          </p>
        </div>
        <div className="st-actions">
          <button
            type="button"
            className="btn"
            onClick={() => {
              go('quality', undefined, 'metrics')
              seedVisitState('case.scope', { kind: 'policy', key: '' })
            }}
          >
            <History size={15} />
            {tr('策略案例')}
          </button>
          <button type="button" className="btn" disabled={(!dirty && !draft) || busy} onClick={reset}>
            <Undo2 size={15} />
            {tr('重置')}
          </button>
          <button
            type="button"
            className={gated ? 'btn primary' : 'btn'}
            disabled={busy}
            onClick={(event) => {
              if (!event.currentTarget.form?.reportValidity()) return
              go('quality', undefined, 'policy')
              seedVisitState('quality.candidate', values)
            }}
          >
            <FlaskConical size={16} />
            {tr('对比评测')}
          </button>
          <button type="button" className="btn" onClick={() => go('policies', undefined, 'release')}>
            <ShieldCheck size={16} />
            {tr('策略上线')}
          </button>
          {!gated && (
            <button className="btn primary" disabled={!dirty || busy}>
              <CloudUpload size={16} />
              {tr('发布策略')}
            </button>
          )}
        </div>
      </header>
      {alert}
      <div className="st-split">
        <div className="st-stack">
          <section className="panel st-policy">
            <h3>
              <Fingerprint size={18} />
              {tr('交互与意图')}
            </h3>
            <PolicyRow title={tr('最低置信度')} hint={tr('低于阈值的已识别意图将被拦截。')}>
              <div className="st-meter">
                <RangeInput
                  aria-label={tr('最低置信度')}
                  min="0"
                  max="1"
                  step=".01"
                  aria-valuetext={Math.round(values.minConfidence * 100) + '%'}
                  value={values.minConfidence}
                  onChange={(e) => update({ minConfidence: +e.target.value })}
                />
                <strong>{Math.round(values.minConfidence * 100)}%</strong>
              </div>
            </PolicyRow>
            <PolicyRow
              title={tr('预测性准备')}
              hint={tr('每轮预取本地只读结果，正式输入后可预绑定 GET 和 SQL 参数。')}
            >
              <Toggle checked={values.allowPredict} onChange={(allowPredict) => update({ allowPredict })}>
                {tr('允许预测')}
              </Toggle>
            </PolicyRow>
            <PolicyRow title={tr('用户打断')} hint={tr('允许新一轮输入打断当前生成。已提交任务独立运行。')}>
              <div className="st-actions">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => go('voice', undefined, 'interruptions')}
                >
                  {tr('配置打断策略')}
                  <ArrowUpRight size={13} />
                </button>
                <Toggle
                  checked={values.allowInterrupt}
                  onChange={(allowInterrupt) => update({ allowInterrupt })}
                >
                  {tr('允许打断')}
                </Toggle>
              </div>
            </PolicyRow>
          </section>
          <section className="panel st-policy">
            <h3>
              <ShieldCheck size={18} />
              {tr('执行与审批')}
            </h3>
            <PolicyRow title={tr('人工审批')} hint={tr('流程中的审批节点可进一步提高要求。')}>
              <select
                aria-label={tr('审批方式')}
                value={values.approval}
                onChange={(e) => update({ approval: e.target.value as Policy['approval'] })}
              >
                <option value="write">{tr('写入与风险操作')}</option>
                <option value="all">{tr('全部操作')}</option>
              </select>
            </PolicyRow>
            <PolicyRow title={tr('执行超时')} hint={tr('单次任务的最长等待时间。')}>
              <label>
                <input
                  aria-label={tr('执行超时')}
                  required
                  type="number"
                  min="100"
                  max="120000"
                  value={values.timeoutMs}
                  onChange={(e) => update({ timeoutMs: +e.target.value })}
                />
                {tr('毫秒')}
              </label>
            </PolicyRow>
            <PolicyRow title={tr('失败重试')} hint={tr('仅对可重试的幂等操作生效。')}>
              <label>
                <input
                  aria-label={tr('失败重试')}
                  required
                  type="number"
                  min="0"
                  max="5"
                  value={values.retries}
                  onChange={(e) => update({ retries: +e.target.value })}
                />
                {tr('次')}
              </label>
            </PolicyRow>
            <PolicyRow title={tr('并发上限')} hint={tr('同时运行的任务数量。')}>
              <label>
                <input
                  aria-label={tr('并发上限')}
                  required
                  type="number"
                  min="1"
                  max="100"
                  value={values.maxConcurrent}
                  onChange={(e) => update({ maxConcurrent: +e.target.value })}
                />
                {tr('个')}
              </label>
            </PolicyRow>
          </section>
        </div>
        <aside className="panel st-aside st-stack">
          <h3>
            <Network size={17} />
            {tr('生效范围')}
          </h3>
          <select
            aria-label={tr('生效范围')}
            value={values.agentId || ''}
            onChange={(e) => update({ agentId: e.target.value || undefined })}
          >
            <option value="">{tr('全部智能体')}</option>
            {state.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <p className="st-muted">
            {values.agentId
              ? tr('该策略仅应用于选中的智能体。其他智能体使用平台默认策略。')
              : tr('此策略将作用于工作区内所有智能体。')}
          </p>
          <section className="st-note">
            <h4>
              <LockKeyhole size={15} />
              {tr('平台约束')}
            </h4>
            <p>{tr('外部写入、MCP 工具和中高风险操作必须经过人工审批。未获授权的能力不可调用。')}</p>
          </section>
          <button
            className="btn"
            type="button"
            onClick={() => {
              go('deployment')
            }}
          >
            <History size={16} />
            {tr('版本与回滚')}
          </button>
        </aside>
      </div>
    </form>
  )
}
