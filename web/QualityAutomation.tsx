import { useReportArchive } from './useReportArchive'
import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlarmClock,
  ArrowUpRight,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  ClipboardList,
  FlaskConical,
  History,
  ListFilter,
  LoaderCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  ScanSearch,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react'
import type {
  AutomationConfig,
  AutomationRun,
  AutomationState,
  InspectionPreview,
  InspectionRule,
  Thresholds,
} from '../qualityConfig'
import { api, ApiError, Modal, toast, type PageProps } from './ui'
import { useT, Language } from './i18n'
import { useVisitState } from './navigation'
import { metricLabels, ruleLabels } from './qualityLabels'
import './quality-automation.css'

type Metric = keyof Thresholds
type Numeric = 'intervalMinutes' | 'sampleRate' | 'lookbackHours' | 'latencyMs' | 'confidence'
type Limits = { min: number; max: number; unit?: string; whole?: boolean }
type Editor = { value: AutomationConfig; change: (patch: Partial<AutomationConfig>) => void }
type Links = Pick<PageProps, 'state' | 'go'>
type Draft = Pick<AutomationState, 'revision' | 'config'>
const percent = { min: 0, max: 100, unit: '%' }
const metrics: Record<Metric, Limits & { initial: number }> = {
  minPassRate: { ...percent, initial: 100 },
  maxRegressions: { min: 0, max: 100000, whole: true, initial: 0 },
  maxBlockedRate: { ...percent, initial: 10 },
  maxApprovalRate: { ...percent, initial: 20 },
  maxCallsPerCase: { min: 0, max: 1000, initial: 2 },
  minSamples: { min: 1, max: 100000, whole: true, initial: 1 },
}
const limits: Record<Numeric, Limits> = {
  intervalMinutes: { min: 1, max: 1440, unit: '分钟', whole: true },
  sampleRate: { ...percent, min: 1 },
  lookbackHours: { min: 1, max: 720, unit: '小时', whole: true },
  latencyMs: { min: 1, max: 120000, unit: 'ms', whole: true },
  confidence: percent,
}
const checks = Object.keys(metrics) as Metric[]
const rules = Object.keys(ruleLabels) as InspectionRule[]
const valid = (v: number, l: Limits) => v >= l.min && v <= l.max && (!l.whole || Number.isInteger(v))
const enabled = (c: AutomationConfig) => c.retest || c.inspect
function invalid(c: AutomationConfig) {
  if (c.enabled && !enabled(c)) return '请至少启用实验复测或轮次抽检。'
  if (c.inspect && !c.rules.length) return '请至少选择一条抽检规则。'
  if (
    (Object.keys(limits) as Numeric[]).some((k) => !valid(c[k], limits[k])) ||
    checks.some((k) => c.thresholds[k] !== null && !valid(c.thresholds[k], metrics[k]))
  )
    return '请检查标红的数值范围。'
  return ''
}
function same(a: AutomationConfig, b: AutomationConfig) {
  return (Object.keys(a) as (keyof AutomationConfig)[]).every((k) =>
    k === 'rules'
      ? rules.every((rule) => a.rules.includes(rule) === b.rules.includes(rule))
      : k === 'thresholds'
        ? checks.every((check) => a.thresholds[check] === b.thresholds[check])
        : a[k] === b[k],
  )
}

function Switch({ name, checked, change }: { name: string; checked: boolean; change: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      className="qa-switch"
      aria-label={name}
      aria-checked={checked}
      onClick={() => change(!checked)}
    >
      <i aria-hidden="true" className="switch-track" />
    </button>
  )
}
function NumberField({
  label,
  range,
  value,
  set,
}: {
  label: string
  range: Limits
  value: number | null
  set: (v: number) => void
}) {
  const tr = useT()
  const invalid = value !== null && !valid(value, range)
  const hint = range.min + '–' + range.max + (range.whole ? ' · ' + tr('整数') : '')
  return (
    <div className="qa-field">
      <div>
        <input
          aria-label={label}
          type="number"
          disabled={value === null}
          min={range.min}
          max={range.max}
          step={range.whole ? 1 : 'any'}
          required
          aria-invalid={invalid}
          title={hint}
          placeholder="—"
          value={value !== null && Number.isFinite(value) ? value : ''}
          onChange={(e) => set(e.target.valueAsNumber)}
        />
        {range.unit && <span>{tr(range.unit)}</span>}
      </div>
      {invalid && <small className="danger">{hint}</small>}
    </div>
  )
}
function Setting({ name, label, value, change }: { name: Numeric; label: string } & Editor) {
  return (
    <div className="qa-setting">
      <span>{label}</span>
      <NumberField
        label={label}
        range={limits[name]}
        value={value[name]}
        set={(n) => change({ [name]: n })}
      />
    </div>
  )
}
const dates = (locale: string) =>
  new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
const formats = { 'zh-CN': dates('zh-CN'), en: dates('en') }
function useDate() {
  return formats[useContext(Language)].format
}
type Archive = ReturnType<typeof useReportArchive>
function Retest({
  value,
  change,
  server,
  state,
  go,
  archive,
}: Editor & Links & { server: AutomationState; archive: Archive }) {
  const tr = useT()
  const format = useDate()
  const { reports } = archive
  const options = useMemo(
    () =>
      reports.map((r) => (
        <option key={r.id} value={r.id}>
          {[r.name, format(r.at), r.source === 'scheduled' ? tr('系统') : r.operator, '#' + r.id.slice(0, 8)]
            .filter(Boolean)
            .join(' · ')}
        </option>
      )),
    [reports, format, tr],
  )
  const selected = reports.find((r) => r.id === value.reportId)
  const snapshot = !!value.reportId && value.reportId === server.config.reportId && server.candidate
  const candidate = selected?.candidate || snapshot || state.policy
  const count = checks.filter((k) => value.thresholds[k] !== null).length
  const [last, setLast] = useState<Partial<Record<Metric, number>>>({})
  function threshold(key: Metric, n: number | null) {
    change({ thresholds: { ...value.thresholds, [key]: n } })
  }
  return (
    <section className="panel qa-card">
      <header className="qa-between">
        <h2>
          <FlaskConical size={18} />
          {tr('实验复测')}
        </h2>
        <Switch name={tr('实验复测')} checked={value.retest} change={(retest) => change({ retest })} />
      </header>
      <p className="qa-hint">{tr('对比线上与候选参数，生成独立实验报告。不会应用策略或调用模型。')}</p>
      <label className="field">
        {tr('复测参数')}
        <select
          disabled={!value.retest}
          value={value.reportId || ''}
          onChange={(e) => change({ reportId: e.target.value || undefined })}
        >
          <option value="">{tr('当前线上策略')}</option>
          {value.reportId && !selected && (
            <option value={value.reportId}>
              {snapshot
                ? server.name || tr('已保存的参数快照')
                : archive.pending
                  ? tr('读取实验记录…')
                  : tr('实验已移除，请重新选择')}
            </option>
          )}
          {options}
        </select>
      </label>
      <div className="qa-hint qa-between">
        <span>
          {tr('最低置信度')} {Number((candidate.minConfidence * 100).toFixed(2))}% ·{' '}
          {tr(candidate.approval === 'all' ? '全部操作' : '写入与风险操作')}
        </span>
        <button
          className="qa-link"
          onClick={() => go('quality', selected?.sampleVersion ? selected.id : undefined, 'policy')}
        >
          {tr(selected?.sampleVersion ? '原实验' : '策略对比评测')}
          <ArrowUpRight size={13} />
        </button>
      </div>
      <div className="qa-divider qa-between">
        <h3>
          <SlidersHorizontal size={15} />
          {tr('指标阈值')}
        </h3>
        <span className="qa-hint">
          {tr('已启用')} {count} / {checks.length}
        </span>
      </div>
      <p className="qa-hint">
        {tr(
          count
            ? '手动评测与自动复测均使用这些阈值，所有启用项都达标才算通过。'
            : '未设置阈值，实验报告仅展示实际指标。',
        )}
      </p>
      <div className="qa-metrics">
        {checks.map((k) => {
          const n = value.thresholds[k]
          const label = tr(metricLabels[k])
          return (
            <div key={k} className="qa-metric">
              <label>
                <input
                  type="checkbox"
                  checked={n !== null}
                  onChange={(e) => {
                    if (n !== null && valid(n, metrics[k])) setLast({ ...last, [k]: n })
                    threshold(k, e.target.checked ? (last[k] ?? metrics[k].initial) : null)
                  }}
                />
                {label}
              </label>
              <span title={tr(k.startsWith('min') ? '最低值' : '最高值')}>
                {k.startsWith('min') ? '≥' : '≤'}
              </span>
              <NumberField range={metrics[k]} label={label} value={n} set={(v) => threshold(k, v)} />
            </div>
          )
        })}
      </div>
    </section>
  )
}

function Inspection({
  value,
  change,
  preview,
  busy,
  invalid,
}: Editor & { preview: () => void; busy: boolean; invalid: boolean }) {
  const tr = useT()
  return (
    <section className="panel qa-card">
      <header className="qa-between">
        <h2>
          <ScanSearch size={18} />
          {tr('轮次抽检')}
        </h2>
        <Switch
          name={tr('轮次抽检')}
          checked={value.inspect}
          change={(inspect) => change({ inspect, autoCollect: inspect && value.autoCollect })}
        />
      </header>
      <p className="qa-hint">{tr('从有用户文本的真实轮次抽样，排除生成中、已通过或已收录的轮次。')}</p>
      <div className="qa-pair">
        <Setting name="sampleRate" label={tr('抽检比例')} value={value} change={change} />
        <Setting name="lookbackHours" label={tr('回溯时长')} value={value} change={change} />
      </div>
      <div className="qa-divider qa-between">
        <h3>
          <ListFilter size={16} />
          {tr('抽检规则')}
        </h3>
        <span className="qa-hint">{tr('命中任一项')}</span>
      </div>
      <div className="qa-rule-list">
        {rules.map((rule) => (
          <label key={rule}>
            <input
              type="checkbox"
              checked={value.rules.includes(rule)}
              onChange={(e) =>
                change({
                  rules: e.target.checked ? [...value.rules, rule] : value.rules.filter((x) => x !== rule),
                })
              }
            />
            {tr(ruleLabels[rule])}
          </label>
        ))}
      </div>
      <div className="qa-pair">
        <div>
          <Setting name="latencyMs" label={tr('回复时长')} value={value} change={change} />
          <small>{tr(value.rules.includes('slow') ? '超出此时长时命中' : '勾选回复超时后生效')}</small>
        </div>
        <div>
          <Setting name="confidence" label={tr('置信度')} value={value} change={change} />
          <small>
            {tr(value.rules.includes('lowConfidence') ? '任一意图低于此值时命中' : '勾选低置信度后生效')}
          </small>
        </div>
      </div>
      <div className={'qa-collect' + (value.autoCollect ? ' is-on' : '')}>
        <div className="qa-between">
          <h3>{tr('自动收录 Badcase')}</h3>
          <fieldset disabled={!value.inspect}>
            <Switch
              name={tr('自动收录 Badcase')}
              checked={value.autoCollect}
              change={(autoCollect) => change({ autoCollect })}
            />
          </fieldset>
        </div>
        <p className="qa-hint">
          {tr(
            value.autoCollect
              ? '手动和定时运行都会写入待分析案例，每次最多 100 条。'
              : '关闭时仅显示命中轮次，不写入案例。',
          )}
        </p>
      </div>
      <button className="btn qa-preview-btn" disabled={!value.inspect || invalid} onClick={preview}>
        {busy ? <LoaderCircle className="spin" size={15} /> : <ShieldCheck size={15} />}
        {tr('只读预演')}
      </button>
      <p className="qa-hint">{tr('使用当前表单预演抽检，不会保存配置、生成实验或收录案例。')}</p>
    </section>
  )
}

function Hits({ batch, go, state }: { batch: InspectionPreview } & Links) {
  const tr = useT()
  const cases = new Map((state.badCases ?? []).map((c) => [c.messageId, c.id]))
  return (
    <div className="qa-hits">
      {batch.hits.map((hit) => {
        const caseId = hit.caseId || cases.get(hit.messageId)
        return (
          <div key={hit.messageId} className="qa-hit">
            <div>
              <p>{hit.text}</p>
              <div className="qa-flex">
                {hit.reasons.map((k) => (
                  <span className="tag" key={k}>
                    {tr(ruleLabels[k])}
                  </span>
                ))}
              </div>
            </div>
            <div className="qa-flex">
              <button className="qa-link" onClick={() => go('quality', hit.messageId, 'metrics')}>
                {tr('查看轮次')}
                <ArrowUpRight size={13} />
              </button>
              {caseId && (
                <button className="qa-link" onClick={() => go('quality', caseId, 'cases')}>
                  {tr('查看 Badcase')}
                  <ArrowUpRight size={13} />
                </button>
              )}
            </div>
          </div>
        )
      })}
      {batch.hits.length < batch.matched && (
        <p className="qa-hint">
          {tr('仅展示最近的命中轮次')} · {batch.hits.length} / {batch.matched}
        </p>
      )}
    </div>
  )
}
function Counts({ batch }: { batch: InspectionPreview }) {
  const tr = useT()
  return (
    <div className="qa-counts">
      <span>
        {tr('符合范围')} <b>{batch.eligible}</b>
      </span>
      <span>
        {tr('抽检轮次')} <b>{batch.sampled}</b>
      </span>
      <span>
        {tr('命中轮次')} <b>{batch.matched}</b>
      </span>
      {'collected' in batch && (
        <span>
          {tr('新增案例')} <b>{String(batch.collected)}</b>
        </span>
      )}
    </div>
  )
}
function ConditionSnapshot({ config: c }: { config: AutomationConfig }) {
  const tr = useT()
  const active = checks.filter((k) => c.thresholds[k] !== null)
  return (
    <details className="qa-conditions">
      <summary>
        <ChevronDown size={14} />
        <b>{tr('运行时配置')}</b>
        {c.inspect && (
          <span>
            {c.sampleRate}% · {c.lookbackHours} {tr('小时')} · {tr('抽检规则')} {c.rules.length}
          </span>
        )}
        {c.retest && (
          <span>
            {tr('指标阈值')} {active.length}
          </span>
        )}
      </summary>
      <div>
        {c.enabled && (
          <p>
            {tr('运行间隔')} · {c.intervalMinutes} {tr('分钟')}
          </p>
        )}
        {c.inspect && (
          <>
            <p>{tr(c.autoCollect ? '已启用自动收录' : '已关闭自动收录')}</p>
            <div className="qa-flex">
              {c.rules.map((rule) => (
                <span className="tag" key={rule}>
                  {tr(ruleLabels[rule])}
                  {rule === 'slow'
                    ? ' > ' + c.latencyMs + ' ms'
                    : rule === 'lowConfidence'
                      ? ' < ' + c.confidence + '%'
                      : ''}
                </span>
              ))}
            </div>
          </>
        )}
        {c.retest && (
          <p>
            {tr('复测参数')} · {c.reportId ? tr('已保存的参数快照') : tr('当前线上策略')}
          </p>
        )}
        {c.retest && !!active.length && (
          <div className="qa-flex">
            {active.map((k) => (
              <span className="tag" key={k}>
                {tr(metricLabels[k])} {k.startsWith('min') ? '≥' : '≤'} {c.thresholds[k]}
                {metrics[k].unit}
              </span>
            ))}
          </div>
        )}
      </div>
    </details>
  )
}
function Run({
  item,
  latest,
  state,
  go,
  archive,
}: { item: AutomationRun; latest: boolean; archive: Archive } & Links) {
  const tr = useT()
  const format = useDate()
  const report = archive.reports.find((r) => r.id === item.reportId)
  const checked = !!report?.checks?.length
  const failed = report?.checks?.filter((c) => !c.passed) || []
  return (
    <details className="qa-run" open={latest}>
      <summary>
        <span className="qa-flex">
          {item.error ? <CircleAlert size={16} className="danger" /> : <CircleCheck size={16} />}
          <b>{format(item.at)}</b>
          <span className="tag">{tr(item.source === 'manual' ? '手动运行' : '定时运行')}</span>
          <small>{item.source === 'scheduled' ? tr('系统') : item.operator}</small>
        </span>
        <span className="qa-flex">
          {item.error && <span className="tag red">{tr('运行异常')}</span>}
          {report &&
            (!report.total ? (
              <span className="tag">{tr('无样本')}</span>
            ) : (
              <span className={'tag ' + (failed.length ? 'orange' : checked ? 'green' : '')}>
                {tr(failed.length ? '未达标' : checked ? '已达标' : '已复测')}
              </span>
            ))}
          <span>
            {tr('命中轮次')} {item.matched} · {tr('新增案例')} {item.collected}
          </span>
          <ChevronDown size={15} />
        </span>
      </summary>
      <div>
        {item.error && <p className="danger">{tr(item.error)}</p>}
        {item.reportId &&
          (report ? (
            <div className="qa-exp">
              <div className="qa-between">
                <div>
                  <strong>{report.name || tr('实验复测')}</strong>
                  <span>
                    {tr('通过用例')} {report.next.passed} / {report.total} · {tr('回退用例数')}{' '}
                    {report.regressed}
                  </span>
                </div>
                <button className="qa-link" onClick={() => go('quality', report.id, 'policy')}>
                  {tr('查看实验')}
                  <ArrowUpRight size={13} />
                </button>
              </div>
              {!!failed.length && (
                <p>
                  {tr('未达标')} · {failed.map((c) => tr(metricLabels[c.key])).join(' / ')}
                </p>
              )}
            </div>
          ) : (
            <p className="qa-hint">
              {archive.error
                ? tr(archive.error)
                : archive.pending
                  ? tr('读取实验记录…')
                  : tr('这份实验报告已不在保留范围内。')}
            </p>
          ))}
        {item.config && <ConditionSnapshot config={item.config} />}
        {item.config?.inspect !== false && <Counts batch={item} />}
        <Hits batch={item} state={state} go={go} />
      </div>
    </details>
  )
}

const endpoint = '/quality/automation'
type Action = 'load' | 'save' | 'run' | 'preview'
const later = (a: AutomationState | undefined, b: AutomationState) => {
  if (!a || b.revision > a.revision) return b
  if (b.revision < a.revision) return a
  return (b.runs[0]?.at ?? 0) >= (a.runs[0]?.at ?? 0) ? b : a
}

export function QualityAutomation({ state, go }: PageProps) {
  const tr = useT()
  const format = useDate()
  const archive = useReportArchive(state.policyReports)
  const [server, receive] = useState(state.qualityAutomation)
  const [draft, set] = useVisitState<Draft | undefined>('qa.draft', undefined)
  const [preview, show] = useVisitState<(InspectionPreview & { at: number; revision: number }) | undefined>(
    'qa.preview',
    undefined,
  )
  const [pending, wait] = useState<Action>()
  const [error, warn] = useState('')
  const [modal, ask] = useState<'discard' | 'run'>()
  const lock = useRef(false)
  const results = useRef<HTMLDivElement>(null)
  const history = useRef<HTMLDivElement>(null)
  const active = useRef(false)
  const remote = state.qualityAutomation
  useEffect(() => ask(undefined), [server?.revision])
  useEffect(() => {
    active.current = true
    if (!remote) void perform('load')
    return () => {
      active.current = false
    }
  }, [])
  useEffect(() => {
    if (remote) receive((prior) => later(prior, remote))
  }, [remote])
  const stale = !!(draft && server && draft.revision !== server.revision)
  const config = draft?.config || server?.config
  const dirty = !!draft
  const problem = config ? invalid(config) : ''
  const busy = !!pending
  function change(patch: Partial<AutomationConfig>) {
    if (!config || !server || busy) return
    const next = { ...config, ...patch }
    set(
      !stale && same(next, server.config)
        ? undefined
        : { revision: draft?.revision ?? server.revision, config: next },
    )
    show(undefined)
    warn('')
  }
  async function perform(action: Action) {
    if (lock.current || (!server && action !== 'load')) return
    lock.current = true
    wait(action)
    ask(undefined)
    warn('')
    const signal = AbortSignal.timeout(action === 'run' ? 60000 : 20000)
    try {
      if (action === 'preview') {
        const batch = await api<InspectionPreview>(endpoint + '/preview', { config }, 'POST', signal)
        if (!active.current) return
        show({ ...batch, at: Date.now(), revision: server!.revision })
        requestAnimationFrame(() => results.current?.scrollIntoView({ block: 'start' }))
      } else {
        const data =
          action === 'load'
            ? await api<AutomationState>(endpoint, undefined, 'GET', signal)
            : await api<AutomationState>(
                endpoint + (action === 'run' ? '/run' : ''),
                action === 'run' ? { revision: server!.revision } : { revision: draft!.revision, config },
                'POST',
                signal,
              )
        if (!active.current) return
        receive((prior) => later(prior, data))
        if (action === 'save') {
          set(undefined)
          toast('质检配置已保存')
        } else if (action === 'run') {
          toast(data.runs[0]?.error ? '运行异常' : '本次质检已完成', !!data.runs[0]?.error)
          requestAnimationFrame(() => history.current?.scrollIntoView({ block: 'start' }))
        }
        if (action !== 'load') show(undefined)
      }
    } catch (e) {
      if (!active.current) return
      warn(e instanceof Error ? e.message : '操作失败，请稍后重试。')
      if (e instanceof ApiError && e.status === 409) {
        try {
          const latest = await api<AutomationState>(endpoint, undefined, 'GET', AbortSignal.timeout(10000))
          if (active.current) receive((prior) => later(prior, latest))
        } catch {
          /* Manual refresh remains available without losing local edits. */
        }
      }
    } finally {
      wait(undefined)
      lock.current = false
    }
  }
  if (!server || !config)
    return (
      <div className="page qa-page">
        <div className="empty panel">
          {error ? (
            <>
              <p role="alert" className="danger">
                {tr(error)}
              </p>
              <button className="btn" onClick={() => void perform('load')}>
                {tr('重试')}
              </button>
            </>
          ) : (
            tr('正在加载质检配置…')
          )}
        </div>
      </div>
    )
  const editor = { value: config, change }
  const links = { state, go }
  const canRun = !busy && !dirty && enabled(server.config)
  return (
    <div className="page qa-page">
      <header className={dirty ? 'page-head qa-dirty' : 'page-head'}>
        <div>
          <h1>{tr('质检自动化')}</h1>
          <p>{tr('定期复测策略参数，从真实对话中抽检问题轮次。')}</p>
        </div>
        <div className="qa-flex">
          {dirty && (
            <button className="btn" disabled={busy} onClick={() => ask('discard')}>
              <RotateCcw size={15} />
              {tr('还原修改')}
            </button>
          )}
          <button
            className="btn primary"
            disabled={!dirty || stale || busy || !!problem}
            onClick={() => void perform('save')}
          >
            {pending === 'save' ? <LoaderCircle className="spin" size={15} /> : <Save size={15} />}
            {tr('保存配置')}
          </button>
        </div>
      </header>
      {stale ? (
        <div className="qa-warning qa-between" role="alert">
          <span>{tr('配置已在其他位置更新。已保留本页修改，请核对后载入最新配置。')}</span>
          <button className="btn sm" onClick={() => ask('discard')}>
            {tr('载入最新配置')}
          </button>
        </div>
      ) : error || problem ? (
        <div className="qa-warning" role="alert">
          <CircleAlert size={16} />
          {tr(error || problem)}
        </div>
      ) : null}
      {archive.error && (
        <div className="qa-warning qa-between" role="alert">
          {tr(archive.error)}
          <button className="btn sm" onClick={archive.retry}>
            {tr('重试')}
          </button>
        </div>
      )}
      <fieldset className="qa-layout" disabled={busy}>
        <section className="panel qa-schedule">
          <div className="qa-schedule-main">
            <div className="qa-flex">
              <AlarmClock size={18} />
              <h2>{tr('定时运行')}</h2>
              <Switch
                name={tr('定时运行')}
                checked={config.enabled}
                change={(enabled) => change({ enabled })}
              />
            </div>
            <p className="qa-hint">
              {server.config.enabled !== config.enabled ? (
                tr(config.enabled ? '保存后开始计时' : '保存后停止计时')
              ) : server.config.enabled && server.nextAt ? (
                <>
                  {tr('下次运行')} · {format(server.nextAt)}
                </>
              ) : (
                tr('当前仅手动运行')
              )}
            </p>
          </div>
          <Setting name="intervalMinutes" label={tr('运行间隔')} {...editor} />
          <div className="qa-launch">
            <p className="qa-hint">
              {tr(
                dirty
                  ? '修改后请先保存'
                  : !enabled(config)
                    ? '尚未启用复测或抽检'
                    : config.enabled
                      ? '手动运行会重置计时'
                      : '使用已保存的配置',
              )}
            </p>
            <button
              className="btn"
              disabled={!canRun}
              onClick={() => (config.autoCollect && config.inspect ? ask('run') : void perform('run'))}
            >
              {pending === 'run' ? <LoaderCircle className="spin" size={15} /> : <Play size={15} />}
              {tr('立即运行')}
            </button>
          </div>
        </section>
        <Retest archive={archive} {...editor} {...links} server={server} />
        <Inspection
          {...editor}
          busy={pending === 'preview'}
          invalid={!!problem}
          preview={() => void perform('preview')}
        />
      </fieldset>
      {preview && preview.revision === server.revision && (
        <div className="panel qa-preview" ref={results}>
          <div className="qa-between">
            <h2>
              <ShieldCheck size={17} />
              {tr('抽检预演')} <small>{format(preview.at)}</small>
            </h2>
            <span className="tag green">{tr('只读 · 未收录')}</span>
          </div>
          <Counts batch={preview} />
          {!preview.matched && (
            <p className="qa-hint">
              {tr(preview.eligible ? '本次抽样没有命中所选规则。' : '当前时段没有可抽检的轮次。')}
            </p>
          )}
          <Hits batch={preview} {...links} />
        </div>
      )}
      <div className="panel qa-history" ref={history}>
        <header className="qa-between">
          <h2>
            <History size={17} />
            {tr('运行记录')} <small>{tr('保留最近 20 次')}</small>
          </h2>
          <button className="btn sm" disabled={busy} onClick={() => void perform('load')}>
            <RefreshCw size={14} className={pending === 'load' ? 'spin' : ''} />
            {tr('刷新记录')}
          </button>
        </header>
        {server.runs.map((item, i) => (
          <Run archive={archive} key={item.id} item={item} latest={i === 0} {...links} />
        ))}
        {!server.runs.length && (
          <div className="qa-empty">
            <ClipboardList size={23} />
            {tr('暂无运行记录。保存配置后可手动运行一次。')}
          </div>
        )}
      </div>
      {modal && (
        <Modal
          title={tr(modal === 'run' ? '确认自动收录' : '放弃本页修改？')}
          onClose={() => ask(undefined)}
          width={440}
        >
          <div className="qa-confirm">
            <p>
              {tr(
                modal === 'run'
                  ? '本次运行会将命中轮次收录为待分析案例，最多 100 条。仅查看结果请使用只读预演。'
                  : '将使用服务器上的最新配置替换本页尚未保存的修改。',
              )}
            </p>
            <div className="qa-flex">
              <button className="btn" onClick={() => ask(undefined)}>
                {tr('取消')}
              </button>
              {modal === 'run' ? (
                <button className="btn primary" disabled={!canRun} onClick={() => void perform('run')}>
                  {tr('确认运行')}
                </button>
              ) : (
                <button
                  className="btn danger"
                  onClick={() => {
                    set(undefined)
                    show(undefined)
                    warn('')
                    ask(undefined)
                  }}
                >
                  {tr('放弃修改')}
                </button>
              )}
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
