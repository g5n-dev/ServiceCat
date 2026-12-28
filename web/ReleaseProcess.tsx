import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  FlaskConical,
  History,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Undo2,
} from 'lucide-react'
import {
  defaultReleaseConfig,
  type ReleaseCheck,
  type ReleaseConfig,
  type ReleaseRequest,
  type ReleaseStatus,
} from '../release'
import { useT } from './i18n'
import { api, format, Modal, toast, type PageProps } from './ui'
import { seedVisitState, useVisitState } from './navigation'
import { Differences } from './PolicyResults'
import './policy-comparison.css'
import './release.css'

const labels: Record<ReleaseStatus, string> = {
  pending: '等待审批',
  approved: '等待上线',
  rejected: '已驳回',
  cancelled: '已撤销',
  published: '等待复验',
  verified: '复验通过',
  failed: '复验未通过',
  rolledBack: '已回滚',
}
const gates = {
  changed: '策略有变更',
  fresh: '评测依据有效',
  scope: '目标智能体样本',
  regression: '回归失败数',
  metrics: '未达标指标数',
  samples: '最少样本数',
  improved: '最少改善数',
  age: '报告有效期（小时）',
  cases: '未关闭 Badcase 上限',
}
const route = '/quality/release/'
const steps = ['编辑策略', '对比评测', '门禁检查', '上线审批', '确认发布', '上线复验']
const allowed = (request?: ReleaseRequest) => request && ['pending', 'approved'].includes(request.status)

function GateConfig({
  config,
  close,
  active,
  draft,
}: {
  draft?: ReleaseConfig
  config: ReleaseConfig
  close: () => void
  active: number
}) {
  const tr = useT()
  const [form, set] = useState(draft ? { ...config, ...draft } : config)
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const patch = (p: Partial<ReleaseConfig>) => set({ ...form, ...p })
  async function save() {
    if (busy) return
    lock(true)
    try {
      await api<ReleaseConfig>(route + 'config', form, 'POST', AbortSignal.timeout(12000))
      toast(tr('上线门禁已保存'))
      close()
    } catch (e) {
      fail((e as Error).message)
    } finally {
      lock(false)
    }
  }
  const fields = [
    ['minSamples', gates.samples, 1, 10000],
    ['minImproved', gates.improved, 0, 10000],
    ['maxAgeHours', gates.age, 1, 720],
    ['maxOpenCases', gates.cases, 0, 10000],
  ] as const
  return (
    <Modal title={tr('配置门禁')} onClose={() => !busy && close()} width={580}>
      <form
        className="rp-form"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <label className="rp-toggle">
          <input type="checkbox" checked={form.enabled} onChange={() => patch({ enabled: !form.enabled })} />
          {tr('启用上线门禁')}
        </label>
        <p>
          {tr(
            form.enabled
              ? '所有运行策略变更都要先通过对比评测。发布前再次核对线上基线、样本和指标。'
              : '关闭时，运行策略可直接发布，对比评测仍保留原有回归检查。',
          )}
        </p>
        <div className="rp-fields">
          {fields.map(([key, label, min, max]) => (
            <label key={key} className="field">
              {tr(label)}
              <input
                type="number"
                min={min}
                max={max}
                step={1}
                required={key !== 'maxOpenCases'}
                placeholder={key === 'maxOpenCases' ? tr('留空不限制') : undefined}
                value={form[key] ?? ''}
                onChange={(e) => patch({ [key]: e.target.value === '' ? null : e.target.valueAsNumber })}
              />
            </label>
          ))}
        </div>
        <label className="rp-toggle">
          <input
            type="checkbox"
            checked={form.requireApproval}
            onChange={() => patch({ requireApproval: !form.requireApproval })}
          />
          {tr('需要其他管理员审批')}
        </label>
        <p>
          {tr(
            form.requireApproval
              ? '提交人不能自批。可由运营提交、管理员审批，也可由两位不同的管理员分工。'
              : '跳过人工审批。通过门禁后仍需手动确认上线。',
          )}
        </p>
        <label className="rp-toggle">
          <input
            type="checkbox"
            checked={!!form.protectInterruptions}
            onChange={(e) =>
              patch({
                protectInterruptions:
                  e.target.checked === !!config.protectInterruptions
                    ? config.protectInterruptions
                    : e.target.checked,
              })
            }
          />
          {tr('保护打断策略')}
        </label>
        <p>
          {tr('独立于上线门禁。启用后，保存打断设置或全量回滚前会验证固定场景，任何新增退步都会阻止操作。')}
        </p>
        {active > 0 && (
          <div className="rp-warn">
            {tr('保存将撤销未发布的申请')} · {active}
          </div>
        )}
        {error && (
          <p className="rp-warn" role="alert">
            {tr(error)}
          </p>
        )}
        <div className="rp-bar rp-end">
          <button type="button" className="btn" disabled={busy} onClick={close}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={busy || JSON.stringify(config) === JSON.stringify(form)}>
            {tr('保存门禁')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function Checks({ checks }: { checks: ReleaseCheck[] }) {
  const tr = useT()
  return (
    <div className="rp-checks">
      {checks.map((c) => {
        const flag = c.key === 'fresh' || c.key === 'changed'
        const min = c.key === 'samples' || c.key === 'scope' || c.key === 'improved'
        return (
          <div key={c.key} data-gate={c.key} className={c.passed ? 'ok' : 'blocked'}>
            {c.passed ? <CheckCircle2 size={16} /> : <CircleAlert size={16} />}
            <span>{tr(gates[c.key])}</span>
            <small>
              {!flag && (
                <>
                  {Number(c.actual.toFixed(2))} {min ? '≥' : '≤'} {c.limit}
                </>
              )}
            </small>
            <b>{tr(c.passed ? '通过' : '未达标')}</b>
          </div>
        )
      })}
    </div>
  )
}

function RequestId({ id }: { id: string }) {
  const tr = useT()
  return (
    <bdi className="rp-request-id" title={tr('上线申请') + ' · ' + id}>
      #{id.slice(0, 8)}
    </bdi>
  )
}

function RequestSummary({ item }: { item: ReleaseRequest }) {
  const tr = useT()
  return (
    <div className="rp-experiment">
      <FlaskConical size={15} aria-hidden="true" />
      <bdi>{item.name && item.name !== item.reportId ? item.name : tr('候选实验')}</bdi>
      <small title={item.reportId}>#{item.reportId.slice(0, 6)}</small>
    </div>
  )
}

function Timeline({ item: r }: { item: ReleaseRequest }) {
  const tr = useT()
  const rows = [
    [r.createdAt, '提交上线申请', r.createdBy, r.note],
    [r.reviewedAt, r.status === 'rejected' ? '已驳回' : '已批准', r.reviewedBy, r.reviewNote],
    [r.cancelledAt, '已撤销', r.cancelledBy],
    [r.publishedAt, '已上线', r.publishedBy],
    [
      r.verifiedAt,
      r.status !== 'failed' &&
      !r.verifiedMetricFailures &&
      r.verifiedTotal &&
      r.verifiedTotal === r.verifiedPassed
        ? '复验通过'
        : '复验未通过',
      r.verifiedBy,
      (r.verifiedPassed ?? 0) +
        ' / ' +
        (r.verifiedTotal ?? 0) +
        (r.verifiedScopeSamples != null && r.candidate.agentId
          ? ' · ' + tr(gates.scope) + ' ' + r.verifiedScopeSamples
          : '') +
        (r.verifiedMetricFailures ? ' · ' + tr(gates.metrics) + ' ' + r.verifiedMetricFailures : ''),
    ],
    [r.rolledBackAt, '已回滚', r.rolledBackBy],
  ] as const
  return (
    <ol className="rp-timeline">
      {rows.map(([at, text, who, note]) =>
        at ? (
          <li key={text}>
            <b>{tr(text)}</b> · {who} <small>{format(at)}</small>
            {note && <p>{note}</p>}
          </li>
        ) : null,
      )}
    </ol>
  )
}

export default function ReleaseProcess({ state, user, go, id }: PageProps) {
  const tr = useT()
  const config = state.release?.config || defaultReleaseConfig
  const requests = state.release?.requests || []
  const recent = state.policyReports || []
  const admin = user?.role === 'admin'
  const [prefill, clearPrefill] = useVisitState<ReleaseConfig | undefined>('assistant.release', undefined)
  const [settings, configure] = useState(admin && !!prefill)
  const [confirmId, ask] = useState<string>()
  const [busy, lock] = useState(false)
  const [refresh, refreshNow] = useState(0)
  const [error, fail] = useState('')
  const [note, describe] = useVisitState('release.note', '')
  const [opinion, editOpinion] = useVisitState<{ requestId: string; text: string } | undefined>(
    'release.review',
    undefined,
  )
  const [checks, setChecks] = useState<ReleaseCheck[]>()
  const [checking, wait] = useState(false)
  // The default route has no ID. Keep its initial choice alongside the note
  // when returning from an experiment, even if newer reports arrived via SSE.
  const [selection] = useVisitState(
    'release.selection',
    () =>
      id ||
      requests.find((r) => allowed(r) || r.status === 'published')?.id ||
      recent.find((r) => !r.appliedAt)?.id ||
      requests[0]?.id,
  )
  const exact = requests.find((r) => r.id === selection)
  const reportId = exact?.reportId || selection
  const report = recent.find((r) => r.id === reportId)
  const item =
    exact || requests.find((r) => r.reportId === reportId && !['rejected', 'cancelled'].includes(r.status))
  // A cancelled application can be replaced while this same report is open.
  const review = opinion && opinion.requestId === item?.id ? opinion.text : ''
  const live = requests.filter((r) => !!r.publishedAt).sort((a, b) => b.publishedAt! - a.publishedAt!)[0]
  const publication = state.workspaceHistory?.find((v) => v.requestId && v.requestId === item?.id)
  const current =
    !!item &&
    item.id === live?.id &&
    item.status !== 'rolledBack' &&
    (item.publishedRevision ?? 0) === (state.policyRevision ?? 0)
  const pending = requests.filter(allowed)
  const stage = item?.publishedAt ? 5 : item?.status === 'approved' ? 4 : item ? 3 : report ? 2 : 0
  const compare = item || report
  const own = item?.creatorId === user?.id
  const snapshot = item && !allowed(item)
  const showChecks = snapshot ? item.checks : checks
  const passed = !!showChecks?.length && showChecks.every((c) => c.passed)
  const blocked = showChecks?.filter((c) => !c.passed) || []
  const link = (key?: string) => go('policies', key, 'release')
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const rulesChanged = state.qualityAutomation?.revision
  const outstandingCases =
    config.maxOpenCases === null ? undefined : state.badCases?.filter((r) => r.status !== 'closed').length
  // Compare the inputs used by the server. SSE also sends new arrays after
  // retests and reviewer edits, which must not restart an in-flight check.
  const samples = useMemo(
    () =>
      JSON.stringify([
        state.evaluations.map((e) => [e.id, e.agentId, e.text, e.expected]),
        state.badCases
          ?.filter((c) => c.expected.trim())
          .map((c) => [c.id, c.agentId, c.text, c.expected, c.sessionId, c.messageId]),
      ]),
    [state.evaluations, state.badCases],
  )
  const workspace = state.workspaceHistory?.[0]?.seq
  // Credential rotation intentionally does not appear in the public manifest.
  const connection = state.events.findLast((e) => e.type === 'config.connections.saved')?.id
  // Retire the previous verdict and any open confirmation before the next paint.
  useLayoutEffect(() => {
    ask(undefined)
    if (!config.enabled || !reportId || snapshot || !report || report.appliedAt) {
      setChecks(undefined)
      wait(false)
      return
    }
    const c = new AbortController()
    setChecks(undefined)
    wait(true)
    fail('')
    api<{ checks: ReleaseCheck[] }>(
      route + 'check',
      { reportId },
      'POST',
      AbortSignal.any([c.signal, AbortSignal.timeout(30000)]),
    )
      .then((rs) => {
        if (!c.signal.aborted) setChecks(rs.checks)
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message)
      })
      .finally(() => {
        if (!c.signal.aborted) wait(false)
      })
    return () => c.abort()
  }, [
    config.version,
    reportId,
    !!snapshot,
    !!report,
    report?.appliedAt,
    refresh,
    rulesChanged,
    outstandingCases,
    samples,
    workspace,
    connection,
  ])
  async function run(action: 'submit' | 'approve' | 'reject' | 'cancel' | 'publish' | 'verify') {
    if (busy) return
    lock(true)
    fail('')
    const body =
      action === 'submit'
        ? { reportId, note: note.trim(), version: config.version }
        : action === 'approve' || action === 'reject'
          ? { id: item?.id, note: review.trim() }
          : { id: item?.id }
    try {
      const next = await api<ReleaseRequest>(route + action, body, 'POST', AbortSignal.timeout(30000))
      if (!active.current) return
      describe('')
      editOpinion(undefined)
      toast(tr(labels[next.status]))
      if (action === 'submit' || action === 'reject' || action === 'cancel') link(next.id)
    } catch (e) {
      if (active.current) fail((e as Error).message)
    } finally {
      if (active.current) {
        ask(undefined)
        lock(false)
      }
    }
  }
  const goCompare = () => {
    go('quality', undefined, 'policy')
    if (compare) {
      seedVisitState('quality.candidate', compare.candidate)
      seedVisitState('quality.parent', reportId)
    }
  }
  const gatesPanel = useRef<HTMLElement>(null)
  const actionPanel = useRef<HTMLElement>(null)
  function followStep(i: number) {
    if (i === 0) {
      go('policies')
      if (compare) {
        seedVisitState('policy', compare.candidate)
        seedVisitState('policy.previous', state.policy)
      }
      return
    }
    if (i === 1) return reportId ? go('quality', reportId, 'policy') : goCompare()
    if (i === 2 && !config.enabled && admin) return configure(true)
    const target = (i === 2 ? gatesPanel : actionPanel).current
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'nearest' })
  }
  const goBackup = () => go('deployment', item?.backupId)
  const configureButton = admin && (
    <button className="btn" onClick={() => configure(true)} disabled={busy}>
      <SlidersHorizontal size={15} />
      {tr('配置门禁')}
    </button>
  )
  const startOver = (
    <button className="btn" onClick={goCompare}>
      <FlaskConical size={15} />
      {tr(compare ? '带入参数重评' : '开始评测')}
    </button>
  )
  return (
    <main className="page rp">
      <header className="page-head">
        <div>
          <h1>{tr('策略上线')}</h1>
          {publication && (
            <button className="btn sm" onClick={() => go('deployment', String(publication.seq), 'history')}>
              {tr('发布版本管理')} #{publication.seq}
              <ArrowUpRight size={14} />
            </button>
          )}
          <p>{tr('对比候选策略，核对上线条件，并跟踪发布后的复验。')}</p>
        </div>
        <div className="rp-bar">
          <button className="btn" onClick={() => go('deployment')}>
            <History size={15} />
            {tr('版本与回滚')}
          </button>
          {configureButton}
        </div>
      </header>
      <ol className="panel rp-flow">
        {steps.map((s, i) => {
          const done = i < stage || item?.status === 'verified'
          const skipped = i === 3 && !(item?.approvalRequired ?? config.requireApproval)
          return (
            <li
              key={s}
              aria-current={i === stage && !done ? 'step' : undefined}
              className={done ? 'done' : ''}
            >
              <button
                type="button"
                aria-label={tr('前往步骤') + ' ' + (i + 1) + ' · ' + tr(skipped ? '免审批' : s)}
                disabled={busy || (i > 2 && i > stage)}
                onClick={() => followStep(i)}
              >
                <span>{done ? <Check size={15} /> : i + 1}</span>
                <strong>{tr(skipped ? '免审批' : s)}</strong>
              </button>
              <ChevronRight size={14} />
            </li>
          )
        })}
      </ol>
      <div className="rp-body">
        <div className="rp-column">
          <section ref={gatesPanel} tabIndex={-1} className="panel rp-card">
            <div className="rp-bar">
              <h2>
                <ShieldCheck size={17} />
                {tr('上线门禁')}
              </h2>
              <span className={'tag ' + (config.enabled ? 'green' : '')}>
                {tr(config.enabled ? '已启用' : '未启用')} · v{config.version}
              </span>
              <span className={'tag' + (config.protectInterruptions ? ' green' : '')}>
                {tr(config.protectInterruptions ? '打断保护已启用' : '打断保护未启用')}
              </span>
              {config.enabled && (
                <small>{tr(config.requireApproval ? '需要其他管理员审批' : '免审批')}</small>
              )}
            </div>
            {!config.enabled ? (
              <p>
                {tr(
                  admin
                    ? '当前可直接发布。启用门禁后，所有运行策略变更必须经过此流程。'
                    : '请联系管理员启用上线门禁。',
                )}
              </p>
            ) : (
              <p>
                {tr('至少评测')} {config.minSamples} {tr('条，改善不少于')} {config.minImproved}{' '}
                {tr('条，报告限')} {config.maxAgeHours} {tr('小时内')}
                {config.maxOpenCases !== null
                  ? ' · ' + tr('未关闭 Badcase 上限') + ' ' + config.maxOpenCases
                  : ''}
              </p>
            )}
            <div className="rp-picker">
              <label htmlFor="rp-experiment">{tr('候选实验')}</label>
              <select
                id="rp-experiment"
                aria-label={tr('候选实验')}
                value={reportId || ''}
                onChange={(e) => link(e.target.value)}
              >
                {!report && (
                  <option value={reportId || ''} disabled>
                    {item?.name || tr(reportId ? '报告不在近期列表' : '选择评测报告')}
                  </option>
                )}
                {recent.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name || format(r.at)} · {r.next.passed}/{r.total} · #{r.id.slice(0, 6)}
                  </option>
                ))}
              </select>
              {reportId && (
                <button className="btn sm" onClick={() => go('quality', reportId, 'policy')}>
                  {tr('实验详情')}
                  <ArrowUpRight size={14} />
                </button>
              )}
            </div>
            {compare && (
              <Differences baseline={compare.baseline} candidate={compare.candidate} state={state} />
            )}
            {!compare && (
              <div className="rp-empty">
                <FlaskConical size={26} />
                <b>{tr(reportId ? '报告已归档或不存在' : '先创建一份策略对比评测')}</b>
                <p>{tr('选择候选参数并运行测试，结果会自动出现在这里。')}</p>
                <div className="rp-bar">
                  <button className="btn" onClick={() => go('policies')}>
                    {tr('编辑策略')}
                  </button>
                  {startOver}
                </div>
              </div>
            )}
            {compare && (
              <>
                <div className="rp-bar">
                  <h3>{tr(snapshot ? '申请时的检查' : '门禁检查')}</h3>
                  {config.enabled && !snapshot && report && !report.appliedAt && (
                    <button
                      className="btn sm"
                      disabled={checking || busy}
                      onClick={() => refreshNow((x) => x + 1)}
                    >
                      <RefreshCw size={14} />
                      {tr('重新检查')}
                    </button>
                  )}
                </div>
                {checking && <p role="status">{tr('正在核对评测依据…')}</p>}
                {showChecks && <Checks checks={showChecks} />}
                {(!report || report.appliedAt) && !snapshot && (
                  <p className="rp-warn">{tr('报告已应用、已过期或缺少明细，请重新评测')}</p>
                )}
                {!snapshot && (
                  <div className="rp-bar">
                    {startOver}
                    {blocked.some((c) => c.key === 'cases') && (
                      <button className="btn" onClick={() => go('quality', undefined, 'cases')}>
                        {tr('Badcase 管理')}
                      </button>
                    )}
                    {blocked.some((c) => c.key === 'metrics') && (
                      <button className="btn" onClick={() => go('quality', undefined, 'automation')}>
                        {tr('质检自动化')}
                      </button>
                    )}
                    {blocked.some((c) => ['samples', 'regression'].includes(c.key)) && (
                      <button className="btn" onClick={() => go('evaluations')}>
                        {tr('测试用例')}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </section>
        </div>
        <aside className="rp-column">
          <section ref={actionPanel} tabIndex={-1} className="panel rp-card">
            <div className="rp-bar">
              <h2>
                {tr('上线申请')}
                {item && <RequestId id={item.id} />}
              </h2>
              {item && <span className="tag">{tr(labels[item.status])}</span>}
            </div>
            {item && <RequestSummary item={item} />}
            {error && (
              <div role="alert" className="rp-warn">
                {tr(error)}
              </div>
            )}
            {!item && (!config.enabled || !report || report.appliedAt) ? (
              <p>{tr(!config.enabled ? '启用门禁后可提交申请。' : '请先选择尚未应用的近期实验。')}</p>
            ) : !item ? (
              <>
                <label className="field">
                  {tr('上线说明')}
                  <textarea
                    rows={3}
                    aria-label={tr('上线说明')}
                    value={note}
                    maxLength={300}
                    onChange={(e) => describe(e.target.value)}
                    placeholder={tr('说明本次调整、影响范围与回滚条件')}
                  />
                </label>
                {!checking && blocked.length > 0 && (
                  <p className="rp-warn">{tr('请先处理未达标的门禁项。')}</p>
                )}
                <button
                  className="btn primary"
                  disabled={busy || checking || !passed || !note.trim()}
                  onClick={() => void run('submit')}
                >
                  {tr('提交上线申请')}
                </button>
              </>
            ) : (
              <>
                <Timeline item={item} />
                {item.status === 'pending' &&
                  (own ? (
                    <p>{tr('提交人不能审批自己的上线申请')}</p>
                  ) : admin ? (
                    <>
                      <label className="field">
                        {tr('审批意见')}
                        <textarea
                          rows={2}
                          aria-label={tr('审批意见')}
                          value={review}
                          maxLength={300}
                          onChange={(e) => editOpinion({ requestId: item.id, text: e.target.value })}
                        />
                      </label>
                      <div className="rp-bar">
                        <button
                          className="btn danger"
                          disabled={busy || !review.trim()}
                          onClick={() => void run('reject')}
                        >
                          {tr('驳回申请')}
                        </button>
                        <button
                          className="btn primary"
                          disabled={busy || checking || !review.trim() || !passed}
                          onClick={() => void run('approve')}
                        >
                          {tr('批准上线')}
                        </button>
                      </div>
                    </>
                  ) : (
                    <p>{tr('等待其他管理员审批。')}</p>
                  ))}
                {item.status === 'approved' && (
                  <button
                    className="btn primary"
                    disabled={busy || checking || !passed}
                    onClick={() => ask(item.id)}
                  >
                    {tr('确认上线')}
                  </button>
                )}
                {allowed(item) && (admin || own) && (
                  <button className="btn" disabled={busy} onClick={() => void run('cancel')}>
                    {tr('撤销申请')}
                  </button>
                )}
                {current && ['published', 'failed'].includes(item.status) && (
                  <button className="btn primary" disabled={busy} onClick={() => void run('verify')}>
                    {tr('上线复验')}
                  </button>
                )}
                {item.backupId && (
                  <button className="btn" onClick={goBackup}>
                    <Undo2 size={15} />
                    {tr('查看回滚备份')}
                  </button>
                )}
                {['cancelled', 'rejected'].includes(item.status) && (
                  <button className="btn" onClick={() => link(item.reportId)}>
                    {tr('重新申请')}
                  </button>
                )}
              </>
            )}
          </section>
          <section className="panel rp-card">
            <div className="rp-bar">
              <h2>
                <History size={16} />
                {tr('上线记录')}
              </h2>
              <small>
                {pending.length} {tr('待处理')}
              </small>
            </div>
            {requests.length === 0 ? (
              <p>{tr('提交后可查看审批意见、发布人及复验结果。')}</p>
            ) : (
              <div className="rp-list">
                {requests.map((r) => (
                  <button
                    key={r.id}
                    onClick={() => link(r.id)}
                    aria-current={item?.id === r.id ? 'true' : undefined}
                  >
                    <span>
                      <b>{r.name && r.name !== r.reportId ? r.name : r.note}</b>
                      <small>
                        <RequestId id={r.id} /> · {r.createdBy} · {format(r.createdAt)} · v{r.configVersion}
                      </small>
                    </span>
                    <span>{tr(labels[r.status])}</span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </aside>
      </div>
      {settings && admin && (
        <GateConfig
          config={config}
          draft={prefill}
          active={pending.length}
          close={() => {
            clearPrefill(undefined)
            configure(false)
          }}
        />
      )}
      {item?.status === 'approved' && confirmId === item.id && (
        <Modal title={tr('确认上线')} onClose={() => !busy && ask(undefined)}>
          <div className="rp-form">
            <strong>
              {tr('上线申请')} <RequestId id={item.id} />
            </strong>
            <RequestSummary item={item} />
            <p>{tr('系统会再次检查门禁并备份当前策略。上线后请立即复验。')}</p>
            <Differences baseline={item.baseline} candidate={item.candidate} state={state} />
            <div className="rp-bar rp-end">
              <button className="btn" disabled={busy} onClick={() => ask(undefined)}>
                {tr('取消')}
              </button>
              <button
                className="btn primary"
                disabled={busy || checking || !passed}
                onClick={() => void run('publish')}
              >
                {tr('立即上线')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </main>
  )
}
