import { compareInterruptions, restoreInterruption } from '../interruptionReplay'
import { useT } from './i18n'
import { useVisitState } from './navigation'
import { useState } from 'react'
import {
  ArrowUpRight,
  ChevronRight,
  CircleDot,
  FileClock,
  FlaskConical,
  History,
  Save,
  ShieldCheck,
  Undo2,
} from 'lucide-react'
import type { Version } from '../shared.ts'
import { api, ApiError, toast } from './ui'
import { additionalBadCases } from '../badcases'
import { useMutation, type StudioProps } from './StudioControls'
import './studio.css'

export default function Deployment({ state, go, id }: StudioProps) {
  const tr = useT()

  const expectedVersion = state.workspaceHistory?.[0]?.seq ?? 0
  const [note, setNote] = useVisitState('deployment.note', '')
  const [selected, setSelected] = useVisitState('deployment.version', id || '')
  const [includeCases, include] = useVisitState('deployment.checkBadCases', false)
  const [issue, setIssue] = useState('')
  const { run, busy, alert, setError, isCurrent } = useMutation()
  const [restoring, setRestoring] = useState(false)
  const versions = state.versions.slice().sort((a, b) => b.createdAt - a.createdAt)
  const current = selected ? versions.find((v) => v.id === selected) : versions[0]
  const gated = !!state.release?.config.enabled
  const extra = additionalBadCases(state)
  async function writeVersion<T>(path: string, data: object) {
    setIssue('')
    try {
      return await api<T>(path, { ...data, evaluationVersion: state.evaluationVersion })
    } catch (err) {
      if (isCurrent() && err instanceof ApiError && err.badCaseId) setIssue(err.badCaseId)
      throw err
    }
  }
  const failure = alert && (
    <>
      {alert}
      {issue && (
        <button className="btn sm" onClick={() => go('quality', issue, 'cases')}>
          {tr('查看失败的 Badcase')} <ArrowUpRight size={14} />
        </button>
      )}
    </>
  )
  const live = state.release?.requests
    .filter((r) => r.publishedAt)
    .sort((a, b) => b.publishedAt! - a.publishedAt!)[0]
  const interruptionReport =
    !gated && current?.interruption
      ? compareInterruptions(
          state.interruption,
          restoreInterruption(state.interruption, current.interruption),
        )
      : undefined
  const blocked = !!state.release?.config.protectInterruptions && !!interruptionReport?.regressions.length
  const canRestore =
    !gated ||
    !!(
      live &&
      live.status !== 'rolledBack' &&
      live.backupId === current?.id &&
      (live.publishedRevision ?? 0) === (state.policyRevision ?? 0)
    )
  const sections = [
    ['agents', '智能体', 'agents'],
    ['flows', '流程', 'flow'],
    ['rules', '意图规则', 'intents'],
  ] as const
  const compare = (key: 'agents' | 'flows' | 'rules') => {
    if (!current) return []
    const names = new Map([...current[key], ...state[key]].map((v) => [v.id, v.name]))
    return [...names].flatMap(([id, name]) => {
      const snapshot = current[key].find((v) => v.id === id)
      const live = state[key].find((v) => v.id === id)
      if (JSON.stringify(snapshot) === JSON.stringify(live)) return []
      return [(!snapshot ? '移除 ' : !live ? '恢复 ' : '修改 ') + name]
    })
  }
  return (
    <section className="page st">
      <header className="page-head">
        <div>
          <h1>
            {tr('快照与回滚')} {expectedVersion > 0 && <span className="tag">#{expectedVersion}</span>}
          </h1>
          <p>{tr('保存当前运行配置，检查变更并回滚至指定版本。')}</p>
        </div>
        <div className="st-actions">
          <button className="btn" onClick={() => go('deployment', undefined, 'history')}>
            <History size={15} />
            {tr('发布版本管理')}
          </button>
          <button className="btn" onClick={() => go('policies', undefined, 'release')}>
            <ShieldCheck size={15} />
            {tr('策略上线')}
          </button>
          <button className="btn" onClick={() => go('evaluations')}>
            <FlaskConical size={15} />
            {tr('回归评估')}
          </button>
        </div>
      </header>
      <div className="st-split">
        <main className="st-stack">
          <section className="panel st-policy">
            <h3>
              <CircleDot size={16} />
              {tr('当前工作区')} <span className="tag green">{tr('生效中')}</span>
            </h3>
            <div className="st-current">
              {sections.map(([key, label, page]) => (
                <button key={key} onClick={() => go(page)}>
                  <span>
                    {tr(label)}
                    <ArrowUpRight size={14} />
                  </span>
                  <strong>{state[key].length}</strong>
                </button>
              ))}
              <button onClick={() => go('policies')}>
                <span>
                  {tr('意图阈值')}
                  <ArrowUpRight size={14} />
                </span>
                <strong>{Math.round(100 * state.policy.minConfidence)}%</strong>
              </button>
            </div>
            <p className="st-muted" style={{ marginBottom: 10 }}>
              {tr('保存快照前，所有选中的用例必须通过。')} {tr('正式用例')} {state.evaluations.length}
            </p>
            {extra.length > 0 && (
              <label className="row" style={{ marginBottom: 12 }}>
                <input
                  type="checkbox"
                  disabled={gated || busy}
                  checked={gated || includeCases}
                  onChange={(e) => include(e.target.checked)}
                />
                {tr('同时检查已标注且未转正式的 Badcase')} · {extra.length}
                {gated && <span className="tag">{tr('门禁要求')}</span>}
              </label>
            )}
            <form
              className="st-actions"
              onSubmit={(e) => {
                e.preventDefault()
                if (busy) return
                setRestoring(false)
                run(async () => {
                  const saved = await writeVersion<Version>('/versions', {
                    note: note.trim(),
                    expectedVersion,
                    checkBadCases: gated || includeCases,
                  })
                  if (!isCurrent()) return
                  setSelected(saved.id)
                  setNote('')
                  toast('已保存当前版本')
                })
              }}
            >
              <input
                value={note}
                aria-label={tr('版本说明')}
                disabled={busy}
                required
                maxLength={200}
                onChange={(e) => setNote(e.target.value)}
                placeholder={tr('简述本次变更')}
              />
              <button className="btn primary" disabled={busy || !note.trim()}>
                <Save size={15} />
                {tr('保存快照')}
              </button>
            </form>
            {!restoring && failure}
          </section>
          <section className="panel st-policy">
            <h3>
              <History size={17} />
              {tr('版本历史')}
            </h3>
            {versions.map((v) => (
              <button
                key={v.id}
                className="st-ver"
                disabled={busy}
                aria-pressed={v.id === current?.id}
                onClick={() => {
                  if (restoring) setError('')
                  setSelected(v.id)
                }}
              >
                <FileClock size={18} />
                <span>
                  <b>{tr(v.note)}</b>
                  <small>
                    {new Date(v.createdAt).toLocaleString('zh-CN', { hour12: false })} · {v.agents.length}{' '}
                    {tr('个智能体 ·')} {v.rules.length} {tr('条规则')}
                  </small>
                </span>
                <ChevronRight size={15} />
              </button>
            ))}
            {!versions.length && <p className="st-empty">{tr('尚无配置快照')}</p>}
          </section>
        </main>
        <aside className="st-aside panel st-stack">
          <h3>
            <History size={17} />
            {tr('回滚预览')}
          </h3>
          {current && (
            <>
              <strong>{tr(current.note)}</strong>
              {!gated &&
                sections.map(([key, label]) => {
                  const diff = compare(key)
                  return (
                    <div key={key}>
                      <div className="st-line">
                        {tr(label)}
                        <small className="st-muted">
                          {diff.length} {tr('项变更')}
                        </small>
                      </div>
                      {diff.map((item, i) => (
                        <p key={i} className="st-muted">
                          {item}
                        </p>
                      ))}
                    </div>
                  )
                })}
              <div className="st-line">
                {tr('运行策略')}
                <small className="st-muted">
                  {JSON.stringify(current.policy) === JSON.stringify(state.policy)
                    ? tr('无变更')
                    : tr('将更新')}
                </small>
              </div>
              {!gated && (
                <div className="st-line">
                  {tr('打断控制')}
                  <small className="st-muted">
                    {current.interruption &&
                    JSON.stringify(current.interruption) !== JSON.stringify(state.interruption)
                      ? tr('将更新')
                      : tr('无变更')}
                  </small>
                </div>
              )}
              {interruptionReport && (
                <div className="st-muted">
                  {tr('打断验证 · 线上 → 快照')} · {interruptionReport.suite}
                  <div>
                    {interruptionReport.baseline} / {interruptionReport.rows.length} →{' '}
                    {interruptionReport.passed} / {interruptionReport.rows.length}
                  </div>
                  {!!interruptionReport.regressions.length && (
                    <p role="status" style={{ color: blocked ? 'var(--red)' : 'var(--orange)' }}>
                      {interruptionReport.regressions.map((name) => tr(name)).join(' · ')} ·{' '}
                      {tr(blocked ? '打断保护已阻止回滚' : '新增退步')}
                    </p>
                  )}
                </div>
              )}
              <p className="st-muted">
                {tr(
                  gated
                    ? canRestore
                      ? '将仅恢复本次发布前的运行策略，保留其他配置。'
                      : '仅可回滚当前发布的原始备份'
                    : '快照不包含会话、业务数据、能力和模型凭证。回滚前将自动保存当前配置。',
                )}
                {tr('回滚前复测正式用例和已标注的 Badcase，只拦截新增失败。')}
              </p>
              {restoring && failure}
              <button
                className="btn"
                disabled={busy || !canRestore || blocked}
                onClick={() => {
                  if (
                    !confirm(
                      gated
                        ? tr('确认恢复本次上线前的策略？')
                        : tr('确认回滚到「') +
                            tr(current.note) +
                            tr('」吗？智能体、流程、意图、策略和打断控制将立即更新。'),
                    )
                  )
                    return
                  setSelected(current.id)
                  setRestoring(true)
                  run(async () => {
                    await writeVersion<{ ok: true }>(
                      '/versions/' + encodeURIComponent(current.id) + '/rollback',
                      {
                        expectedVersion,
                        expectedScope: gated ? 'policy' : 'workspace',
                      },
                    )
                    if (!isCurrent()) return
                    toast('已回滚到「' + current.note + '」')
                  })
                }}
              >
                <Undo2 size={15} />
                {tr('回滚到此版本')}
              </button>
            </>
          )}
          {!current && (
            <p className="st-muted">
              {tr(
                selected
                  ? '指定版本不存在，请从历史记录中重新选择。'
                  : '保存快照后，在此检查回滚将带来的变更。',
              )}
            </p>
          )}
        </aside>
      </div>
    </section>
  )
}
