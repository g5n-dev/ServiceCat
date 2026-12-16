import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight,
  BookmarkPlus,
  CheckCircle2,
  CircleHelp,
  CircleX,
  History,
  LoaderCircle,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import type { EvidenceReport, MetricResult } from '../evidence'
import {
  judge,
  matchDigest,
  ruleLimits,
  type Gate,
  type RuleVersion,
  type RuleHistory,
  type RuleRecord,
  type Verdict,
} from '../evidenceRules'
import { api, ApiError, Modal, toast, type PageProps } from './ui'
import { useT } from './i18n'
import { ReplyChecksEditor } from './ReplyChecksEditor'
import { checkReply, verdict as replyVerdict, type ReplyCheck } from '../replyChecks'
import { RuleCases } from './EvidenceCases'
import { useVisitState } from './navigation'
import { resolveRuleReturn, type RuleReturn } from './evidenceReturn'
import './evidence-rules.css'

type Props = {
  go: PageProps['go']
  example?: boolean
  report: EvidenceReport
  onChange: (history: RuleHistory) => void
}
type Tab = 'edit' | 'history' | 'records'
type Tr = ReturnType<typeof useT>
type Reading = Verdict['results'][number]
const statusLabels = { pass: '达标', fail: '未达标', unknown: '样本不足' }
const tabs = { edit: '编辑规则', history: '版本历史', records: '评测记录' }
const same = (a: Gate, b: Gate) =>
  a.key === b.key && a.layer === b.layer && a.unit === b.unit && a.scope === b.scope && a.stat === b.stat
const signature = (g: Gate) => JSON.stringify([g.key, g.layer, g.unit, g.stat, g.scope, g.op])
const nameOf = (gate: Gate | MetricResult, tr: Tr) =>
  gate.key.startsWith('custom.') ? gate.name : tr(gate.name)
const scopeName = (s: Gate['scope']) => (s === 'delta' ? 'Δ B − A' : s.toUpperCase())
const unitOf = (g: Gate, tr: Tr) => (g.scope === 'delta' && g.unit === '%' ? tr('百分点') : tr(g.unit))
const format = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 5 })
const stamp = (t: number) =>
  new Date(t).toLocaleString(document.documentElement.lang || 'zh-CN', { hour12: false })
const title = (r: { run: string; other?: string }) =>
  r.other ? 'A · ' + r.run + '　 B · ' + r.other : 'A · ' + r.run
const statTitle = (g: Gate, tr: Tr) => (g.stat === 'p95' ? 'P95' : tr('汇总值'))
const condition = (g: Gate, tr: Tr) =>
  (g.op === 'gte' ? '≥ ' : '≤ ') + g.target + ' ' + unitOf(g, tr) + ' · n ≥ ' + g.minN
const validNumber = (n: number) => Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER
function validate(gates: Gate[], checks: ReplyCheck[]) {
  if (!gates.length && !checks.length) return '请至少添加一项指标门槛或回复检查'
  for (const c of checks) {
    if (!c.name.trim()) return '请为每个检查项填写名称。'
    if (c.type === 'reference') continue
    if ((c.type === 'answer' || c.type === 'aiLabel') && !c.whenIntent?.trim())
      return '请填写需要判断的意图。'
    if (c.type === 'aiLabel') {
      const labels = c.labels?.map((x) => x.trim()) ?? []
      const accept = c.acceptedLabels?.map((x) => x.trim()) ?? []
      if (
        labels.length < 2 ||
        labels.length > 8 ||
        labels.some((x) => !x || x.length > 24) ||
        new Set(labels).size !== labels.length
      )
        return '请填写 2 至 8 个不同标签，每项最多 24 个字符。'
      if (
        !accept.length ||
        accept.length >= labels.length ||
        new Set(accept).size !== accept.length ||
        accept.some((x) => !labels.includes(x))
      )
        return '请选择至少一个通过标签，并保留未通过标签。'
    }
    if (!c.value.trim()) return '请填写回复检查内容。'
    if (
      (c.type === 'ai' || c.type === 'aiLabel') &&
      (c.threshold == null || !Number.isInteger(c.threshold) || c.threshold < 0 || c.threshold > 100)
    )
      return '通过分数须为 0 至 100 的整数。'
    if ((c.type === 'minLength' || c.type === 'maxLength') && !/^[1-9]\d{0,4}$/.test(c.value.trim()))
      return '字数要求须为 1 至 99999 的整数。'
    if (
      (c.type === 'includes' || c.type === 'excludes' || c.type === 'answer') &&
      c.value.trim().split('\n').length > 20
    )
      return '每个检查项最多填写 20 行短语。'
  }
  for (const [i, g] of gates.entries()) {
    if (!validNumber(g.target)) return '请填写有效门槛值。'
    if (!Number.isInteger(g.minN) || g.minN < 1 || g.minN > ruleLimits.minN)
      return '最少样本数须为 1 至 2000 的整数。'
    for (const h of gates.slice(0, i)) {
      if (g.key === h.key && (g.layer !== h.layer || g.unit !== h.unit)) return '指标名称、层级或单位不匹配'
      if (!same(g, h)) continue
      if (g.op === h.op) return '同一指标、范围和统计量的上下限各只能设置一次。'
      if (g.op === 'gte' ? g.target > h.target : h.target > g.target) return '同一指标的下限不能高于上限。'
    }
  }
  return ''
}
function newGate(m: MetricResult, scope: Gate['scope']): Gate {
  const { key, name, layer, unit } = m
  const value = scope === 'delta' ? 0 : m[scope].value
  const op = m.direction === 'lower' ? 'lte' : 'gte'
  return { key, name, layer, unit, scope, stat: 'value', op, target: value ?? 0, minN: 1 }
}
function Badge({ status }: { status: Verdict['status'] }) {
  const tr = useT()
  const Icon = status === 'pass' ? CheckCircle2 : status === 'fail' ? CircleX : CircleHelp
  return (
    <span className={'tag er-badge ' + (status === 'pass' ? 'green' : status === 'fail' ? 'red' : 'orange')}>
      <Icon size={13} />
      {tr(statusLabels[status])}
    </span>
  )
}
function Counts({ verdict }: { verdict?: Verdict }) {
  const tr = useT()
  if (verdict && !verdict.results.length) return <span className="muted">{tr('未设置指标门槛')}</span>
  if (!verdict) return <span className="muted">{tr('尚未发布规则')}</span>
  const count = (status: Verdict['status']) => verdict.results.filter((r) => r.status === status).length
  return (
    <div className="er-row er-counts">
      <Badge status={verdict.status} />
      <span>
        {tr('达标')}{' '}
        <b>
          {count('pass')}/{verdict.results.length}
        </b>
      </span>
      {count('fail') > 0 && (
        <span>
          {tr('未达标')} <b>{count('fail')}</b>
        </span>
      )}
      {count('unknown') > 0 && (
        <span>
          {tr('样本不足')} <b>{count('unknown')}</b>
        </span>
      )}
    </div>
  )
}
function ReadingValue({ gate: g, reading: r }: { gate: Gate; reading: Reading }) {
  const tr = useT()
  return (
    <div className="er-read">
      <Badge status={r.status} />
      <span>
        {r.value == null ? '—' : format(r.value) + ' ' + unitOf(g, tr)} · n={r.n}
      </span>
      <small>{condition(g, tr)}</small>
    </div>
  )
}
type Snapshot = { gates: Gate[]; verdict: Verdict; label: string }
function Compare({ before, after }: { before?: Snapshot; after: Snapshot }) {
  const tr = useT()
  const rows = new Map<string, { gate: Gate; old?: number; next?: number }>()
  before?.gates.forEach((gate, old) => rows.set(signature(gate), { gate, old }))
  after.gates.forEach((gate, next) => rows.set(signature(gate), { ...rows.get(signature(gate)), gate, next }))
  const entries = [...rows.values()].map(({ old, next, gate }) => {
    const a = old == null ? undefined : before?.verdict.results[old]
    const b = next == null ? undefined : after.verdict.results[next]
    return {
      gate,
      a,
      b,
      prior: old == null ? undefined : before?.gates[old],
      changed: a?.status !== b?.status,
    }
  })
  if (!entries.length) return null
  const delta = entries.filter((x) => x.changed && x.a && x.b).length
  return (
    <div className="er-compare">
      <div className="er-row er-between">
        <b>{tr(before ? '判定对比' : '判定明细')}</b>
        {before && (
          <small>
            {tr('结论变化')} {delta} · {tr('新增')} {entries.filter((x) => !x.a).length} · {tr('移除')}{' '}
            {entries.filter((x) => !x.b).length}
          </small>
        )}
      </div>
      {entries.map(({ gate, a, b, prior, changed }) => (
        <div
          key={signature(gate)}
          className={'er-result' + (before && changed ? ' changed' : '') + (!before ? ' single' : '')}
        >
          <div>
            <b>{nameOf(gate, tr)}</b>
            <small>
              {tr(gate.layer)} · {scopeName(gate.scope)} · {statTitle(gate, tr)}
            </small>
          </div>
          {before && (
            <div>
              <small>{before.label}</small>
              {a && prior ? (
                <ReadingValue gate={prior} reading={a} />
              ) : (
                <span className="muted">{tr('未设置')}</span>
              )}
            </div>
          )}
          {before && <ArrowRight size={14} />}
          <div>
            <small>{after.label}</small>
            {b ? <ReadingValue gate={gate} reading={b} /> : <span className="muted">{tr('已移除')}</span>}
          </div>
        </div>
      ))}
    </div>
  )
}
function GateInput({
  gate: g,
  i,
  metrics,
  change,
  remove,
  reading,
}: {
  gate: Gate
  i: number
  metrics: MetricResult[]
  change: (gate: Gate) => void
  remove: () => void
  reading?: Reading
}) {
  const tr = useT()
  const label = (s: string) => tr(s) + ' ' + (i + 1)
  const patch = (v: Partial<Gate>) => change({ ...g, ...v })
  const metric = metrics.find((m) => m.key === g.key)
  const missing = !metric || metric.layer !== g.layer || metric.unit !== g.unit
  const layers = [...new Set(metrics.map((m) => m.layer))]
  const unit = unitOf(g, tr)
  return (
    <div className="er-gate">
      <div className="er-row er-between">
        <div className="er-row">
          <b className="er-num">{i + 1}</b>
          {reading && (
            <>
              <Badge status={reading.status} />
              <span>
                {tr('实测')} {reading.value == null ? '—' : format(reading.value) + ' ' + unit} · n=
                {reading.n}
              </span>
            </>
          )}
          {missing && <span className="er-warn">{tr('当前批次缺少匹配的指标定义')}</span>}
        </div>
        <button
          className="icon-btn"
          type="button"
          aria-label={label('移除门槛')}
          title={tr('移除门槛')}
          onClick={remove}
        >
          <Trash2 size={15} />
        </button>
      </div>
      <div className="er-inputs">
        <label>
          {tr('指标')}
          <select
            aria-label={label('指标')}
            value={missing ? '' : g.key}
            onChange={(e) => {
              const selected = metrics.find((m) => m.key === e.target.value)
              if (selected) change({ ...newGate(selected, g.scope), minN: g.minN })
            }}
          >
            {missing && (
              <option value="" disabled>
                {nameOf(g, tr)} · {g.unit}
              </option>
            )}
            {layers.map((l) => (
              <optgroup key={l} label={tr(l)}>
                {metrics
                  .filter((m) => m.layer === l)
                  .map((m) => (
                    <option key={m.key} value={m.key}>
                      {nameOf(m, tr)}
                      {m.unit ? ' · ' + tr(m.unit) : ''}
                      {!m.a.n && !m.b.n ? ' · ' + tr('缺少数据') : ''}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label>
          {tr('判定范围')}
          <select
            aria-label={label('判定范围')}
            value={g.scope}
            onChange={(e) => patch({ scope: e.target.value as Gate['scope'] })}
          >
            <option value="a">A · {tr('基准')}</option>
            <option value="b">B · {tr('对比')}</option>
            <option value="delta">B − A · {tr('配对差值')}</option>
          </select>
        </label>
        <label>
          {tr('统计量')}
          <select
            aria-label={label('统计量')}
            value={g.stat}
            onChange={(e) => patch({ stat: e.target.value as Gate['stat'] })}
          >
            <option value="value">{tr('汇总值')}</option>
            {g.unit === 'ms' && <option value="p95">P95</option>}
          </select>
        </label>
        <label>
          {tr('比较方式')}
          <select
            aria-label={label('比较方式')}
            value={g.op}
            onChange={(e) => patch({ op: e.target.value as Gate['op'] })}
          >
            <option value="gte">≥ {tr('下限')}</option>
            <option value="lte">≤ {tr('上限')}</option>
          </select>
        </label>
        <label>
          {tr('门槛值')}
          {unit && ' · ' + unit}
          <input
            aria-label={label('门槛值')}
            type="number"
            step="any"
            value={Number.isFinite(g.target) ? g.target : ''}
            onChange={(e) => patch({ target: e.target.valueAsNumber })}
          />
        </label>
        <label>
          {tr('最少样本')}
          <input
            aria-label={label('最少样本')}
            type="number"
            min="1"
            max="2000"
            step="1"
            value={Number.isFinite(g.minN) ? g.minN : ''}
            onChange={(e) => patch({ minN: e.target.valueAsNumber })}
          />
        </label>
      </div>
    </div>
  )
}
function RuleMeta({ version: v, versions }: { version: RuleVersion; versions: RuleVersion[] }) {
  const tr = useT()
  const parent = versions.find((p) => p.id === v.parent)
  return (
    <div className="er-meta">
      <div className="er-row">
        <b>V{v.seq}</b>
        {v.id === versions[0]?.id && <span className="tag green">{tr('当前发布版')}</span>}
        {v.parent && (
          <small>
            {tr('源自')} {parent ? 'V' + parent.seq : v.parent}
          </small>
        )}
        <small>
          {v.author} · {stamp(v.at)}
        </small>
      </div>
      <p>{v.note}</p>
    </div>
  )
}
function RecordMeta({ record: r, version: v }: { record: RuleRecord; version: RuleVersion }) {
  const tr = useT()
  return (
    <article className="er-meta">
      <div className="er-row">
        <b>V{v.seq}</b>
        <Badge status={r.verdict.status} />
        <small>
          {stamp(r.at)} · {r.author}
        </small>
      </div>
      <b>{title(r)}</b>
      {r.note && <p>{r.note}</p>}
      <details>
        <summary>{tr('追溯信息')}</summary>
        <p>
          {tr('修改原因')} · {v.note}
        </p>
        <small>
          {tr('发布人')} · {v.author} · {stamp(v.at)}
        </small>
        <small>
          {tr('记录编号')} · {r.id}
        </small>
        <small>
          {tr('规则版本')} · {v.id}
        </small>
        <small>A · {r.revA}</small>
        {r.revB && <small>B · {r.revB}</small>}
        {r.matchDigest && (
          <small>
            {tr('配对摘要')} · {r.matchDigest}
          </small>
        )}
      </details>
    </article>
  )
}
function Records({ history: h }: { history: RuleHistory }) {
  const tr = useT()
  const [id, select] = useState(h.records[0]?.id)
  const [previous, compare] = useState(h.records[1]?.id || '')
  const chosen = h.records.find((x) => x.id === id) ?? h.records[0]
  const other = h.records.find((x) => x.id === previous && x.id !== chosen?.id)
  const version = (r: RuleRecord) => h.versions.find((v) => v.id === r.version)!
  if (!chosen) return <p className="er-empty">{tr('暂无评测记录。发布规则后可保存当前批次的判定结果。')}</p>
  const selector = (prior: boolean) => (
    <label className="field">
      {tr(prior ? '对照记录' : '评测记录')}
      <select
        aria-label={tr(prior ? '对照记录' : '选择记录')}
        value={prior ? other?.id || '' : chosen.id}
        onChange={(e) => {
          if (prior) compare(e.target.value)
          else {
            if (e.target.value === previous) compare(chosen.id)
            select(e.target.value)
          }
        }}
      >
        {prior && <option value="">{tr('仅查看所选记录')}</option>}
        {h.records.map((r, i) => (
          <option key={r.id} value={r.id} disabled={prior && r.id === chosen.id}>
            #{h.records.length - i} · V{version(r).seq} · {title(r)} · {stamp(r.at)}
            {r.note ? ' · ' + r.note : ''}
          </option>
        ))}
      </select>
    </label>
  )
  const snapshot = (r: RuleRecord) => ({
    gates: version(r).gates,
    verdict: r.verdict,
    label: '#' + (h.records.length - h.records.indexOf(r)) + ' · V' + version(r).seq,
  })
  return (
    <div className="er-stack">
      <p>{tr('记录保留保存时的数值与结论，不随规则或样本更新。对比前请核对批次和版本。')}</p>
      <div className="er-pair">
        {selector(false)}
        {selector(true)}
      </div>
      <div className={'er-pair' + (other ? '' : ' single')}>
        <RecordMeta record={chosen} version={version(chosen)} />
        {other && <RecordMeta record={other} version={version(other)} />}
      </div>
      <Compare before={other ? snapshot(other) : undefined} after={snapshot(chosen)} />
      <small>{tr('最多保留 100 条记录。规则版本淘汰时，对应记录也会移除。')}</small>
    </div>
  )
}
function Versions({
  example,
  history: h,
  r,
  edit,
}: {
  history: RuleHistory
  r: EvidenceReport
  example?: boolean
  edit: (v: RuleVersion) => void
}) {
  const tr = useT()
  const [id, pick] = useState(h.versions[0]?.id)
  const v = h.versions.find((x) => x.id === id) ?? h.versions[0]
  if (!v) return <p className="er-empty">{tr('暂无历史版本。发布后，即可回看每次修改。')}</p>
  const head = h.versions[0]
  const live = v.id === head.id
  const verdict = judge(v.gates, r.metrics)
  return (
    <div className="er-stack">
      <label className="field">
        {tr('选择版本')}
        <select aria-label={tr('选择版本')} value={v.id} onChange={(e) => pick(e.target.value)}>
          {h.versions.map((x) => (
            <option key={x.id} value={x.id}>
              V{x.seq} · {stamp(x.at)} · {x.author} · {x.note}
            </option>
          ))}
        </select>
      </label>
      <RuleMeta version={v} versions={h.versions} />
      <RuleCases shortcuts example={example} report={r} gates={v.gates} checks={v.checks} version={v} />
      <ReplyChecksEditor checks={v.checks ?? []} />
      <div className="er-row er-between">
        <div>
          <b>{tr('按当前批次重算')}</b>
          <small>{title({ run: r.run.run, other: r.other?.run })}</small>
        </div>
        <Counts verdict={verdict} />
        <button type="button" className="btn primary" onClick={() => edit(v)}>
          <RotateCcw size={15} />
          {tr(live ? '基于此版编辑' : '恢复为草稿')}
        </button>
      </div>
      <Compare
        before={
          live
            ? undefined
            : {
                label: 'V' + head.seq + ' · ' + tr('当前发布版'),
                gates: head.gates,
                verdict: judge(head.gates, r.metrics),
              }
        }
        after={{ label: 'V' + v.seq, gates: v.gates, verdict }}
      />
      <p>{tr('保留最近 50 版。恢复会复制到编辑区，再次发布才会生效。')}</p>
    </div>
  )
}

function SaveRecord({
  report: r,
  version: v,
  onSave,
  close,
}: {
  report: EvidenceReport
  version: RuleVersion
  onSave: (h: RuleHistory) => void
  close: () => void
}) {
  const tr = useT()
  const [note, setNote] = useState('')
  const [busy, wait] = useState(false)
  const [error, warn] = useState('')
  const verdict = judge(v.gates, r.metrics)
  async function submit() {
    if (busy) return
    wait(true)
    warn('')
    try {
      const next = await api<RuleHistory>(
        '/evidence/rules/record',
        {
          version: v.id,
          run: r.run.run,
          revA: r.run.revision,
          other: r.other?.run,
          revB: r.other?.revision,
          matchDigest: r.other ? matchDigest(r.matches) : undefined,
          note: note.trim(),
        },
        'POST',
        AbortSignal.timeout(20000),
      )
      onSave(next)
    } catch (e) {
      warn((e as Error).message)
    } finally {
      wait(false)
    }
  }
  return (
    <Modal
      title={tr('保存本次评测')}
      width={570}
      onClose={() => {
        if (!busy) close()
      }}
    >
      <div className="er-stack er-record">
        <p>{tr('保存下方发布版的判定、实测值和样本数。当前草稿不会写入记录。')}</p>
        <div className="er-meta">
          <b>
            V{v.seq} · {title({ run: r.run.run, other: r.other?.run })}
          </b>
          <Counts verdict={verdict} />
          <small>{v.note}</small>
        </div>
        <label className="field">
          {tr('评测备注')}
          <textarea
            rows={2}
            maxLength={ruleLimits.note}
            value={note}
            disabled={busy}
            placeholder={tr('选填')}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
        {error && <p role="alert">{tr(error)}</p>}
        <div className="er-row er-end">
          <button className="btn" disabled={busy} onClick={close}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={busy} onClick={submit}>
            {busy ? <LoaderCircle className="spin" size={15} /> : <BookmarkPlus size={15} />}
            {tr('确认保存记录')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

function Editor({
  example,
  report: r,
  history: h,
  initial,
  close,
  update,
}: {
  example?: boolean
  report: EvidenceReport
  history: RuleHistory
  initial: Tab
  close: () => void
  update: (h: RuleHistory) => void
}) {
  const tr = useT()
  const head = h.versions[0]
  const [tab, select] = useState<Tab>(initial)
  const [source, origin] = useState<RuleVersion | undefined>(head)
  const [gates, set] = useState<Gate[]>(head?.gates || [])
  const [checks, setChecks] = useState<ReplyCheck[]>(head?.checks ?? [])
  const [base, setBase] = useState<string | null>(head?.id ?? null)
  const [note, reason] = useState('')
  const [pending, wait] = useState(false)
  const [error, warn] = useState('')
  const [conflict, stale] = useState(false)
  const [confirm, ask] = useState<'discard' | RuleVersion>()
  const [record, save] = useState(false)
  const [success, announce] = useState('')
  const body = useRef<HTMLDivElement>(null)
  const metrics = useMemo(
    () => [...r.metrics].sort((a, b) => Number(!!(b.a.n || b.b.n)) - Number(!!(a.a.n || a.b.n))),
    [r.metrics],
  )
  const current = head ? judge(head.gates, r.metrics) : undefined
  const result = judge(gates, r.metrics)
  const invalid = validate(gates, checks)
  const dirty =
    source?.id !== head?.id ||
    !!note ||
    JSON.stringify([gates, checks]) !== JSON.stringify([head?.gates ?? [], head?.checks ?? []])
  function go(t: Tab) {
    select(t)
    if (body.current) body.current.scrollTop = 0
  }
  function reset(v: RuleVersion) {
    origin(v)
    set(v.gates)
    setChecks(v.checks ?? [])
    reason('')
    warn('')
    announce('')
    ask(undefined)
    go('edit')
  }
  function edit(next: Gate[]) {
    set(next)
    announce('')
    if (!conflict) warn('')
  }
  function add() {
    const m =
      metrics.find((x) => (x.a.n || x.b.n) && !gates.some((g) => x.key === g.key)) ??
      metrics.find((x) => !gates.some((g) => x.key === g.key)) ??
      metrics[0]
    if (!m) return
    edit([...gates, newGate(m, m.a.n || !m.b.n ? 'a' : 'b')])
    requestAnimationFrame(() =>
      body.current
        ?.querySelectorAll<HTMLSelectElement>('.er-gate .er-inputs label:first-child select')
        .item(gates.length)
        ?.focus(),
    )
  }
  function dismiss() {
    if (pending) return
    if (dirty) ask('discard')
    else close()
  }
  async function loadLatest() {
    if (pending) return
    wait(true)
    try {
      const next = await api<RuleHistory>('/evidence/rules', undefined, undefined, AbortSignal.timeout(15000))
      update(next)
      setBase(next.versions[0]?.id ?? null)
      if (source && !next.versions.some((x) => x.id === source.id)) origin(undefined)
      warn('')
      stale(false)
      announce('已更新发布版并保留草稿。请核对判定差异后再发布。')
    } catch (e) {
      warn((e as Error).message)
    } finally {
      wait(false)
    }
  }
  async function publish() {
    if (pending || invalid || !note.trim() || conflict) return
    wait(true)
    warn('')
    announce('')
    try {
      const next = await api<RuleHistory>(
        '/evidence/rules/publish',
        { base, parent: source?.id, gates, checks, note: note.trim() },
        'POST',
        AbortSignal.timeout(20000),
      )
      update(next)
      setBase(next.versions[0].id)
      reset(next.versions[0])
      announce('新版本已发布')
    } catch (e) {
      warn((e as Error).message)
      stale(e instanceof ApiError && e.status === 409)
    } finally {
      wait(false)
    }
  }
  return (
    <Modal title={tr('评测规则')} width={1000} onClose={dismiss}>
      <div className="er-editor">
        <div className="er-toolbar">
          <nav>
            {(Object.keys(tabs) as Tab[]).map((key) => (
              <button
                key={key}
                type="button"
                aria-label={tr(tabs[key])}
                aria-pressed={tab === key}
                disabled={pending}
                onClick={() => go(key)}
              >
                {tr(tabs[key])}
                {key !== 'edit' && <small>{key === 'history' ? h.versions.length : h.records.length}</small>}
              </button>
            ))}
          </nav>
          {!example && !!head?.gates.length && (
            <button type="button" disabled={pending} className="btn sm" onClick={() => save(true)}>
              <BookmarkPlus size={14} />
              {tr('保存本次评测')}
            </button>
          )}
        </div>
        <div className="er-body" ref={body} inert={pending}>
          {example && (
            <p className="ev-note">{tr('示例仅用于预览。发布会更新工作区规则，示例不能保存为评测记录。')}</p>
          )}
          {success && (
            <div role="status" className="er-row er-success">
              <CheckCircle2 size={14} />
              {tr(success)}
            </div>
          )}
          {tab === 'history' ? (
            <Versions example={example} history={h} r={r} edit={(v) => (dirty ? ask(v) : reset(v))} />
          ) : tab === 'records' ? (
            <Records key={h.records[0]?.id} history={h} />
          ) : (
            <div className="er-stack">
              <div className="er-row er-between">
                <div>
                  <b>{title({ run: r.run.run, other: r.other?.run })}</b>
                  <small>{tr('仅预览当前批次。发布后，工作区所有批次共用此规则。')}</small>
                </div>
                {source && (
                  <span className="tag">
                    {tr('草稿源自')} V{source.seq}
                  </span>
                )}
              </div>
              <div className="er-pair er-verdicts">
                <div className="er-meta">
                  <small>
                    {tr('当前发布版')}
                    {head ? ' · V' + head.seq : ''}
                  </small>
                  <Counts verdict={current} />
                </div>
                <div className="er-meta">
                  <small>{tr('草稿预览')}</small>
                  {invalid ? <span className="muted">{tr(invalid)}</span> : <Counts verdict={result} />}
                </div>
              </div>
              {!invalid && (
                <RuleCases
                  shortcuts
                  example={example}
                  report={r}
                  gates={gates}
                  checks={checks}
                  version={
                    source &&
                    source.gates === gates &&
                    (source.checks === checks || (!source.checks && !checks.length))
                      ? source
                      : undefined
                  }
                />
              )}
              {!!gates.length && (
                <p>
                  {tr(
                    '全部门槛达标才通过。有一项不达标即未通过，否则样本不足时暂不判定。配对差值按 B 减 A 计算，百分比差用百分点表示。',
                  )}
                </p>
              )}
              <div className="er-row er-between">
                <b>
                  {tr('指标门槛')} · {gates.length} / {ruleLimits.gates}
                </b>
                <button
                  type="button"
                  className="btn sm"
                  onClick={add}
                  disabled={gates.length >= ruleLimits.gates || !metrics.length}
                >
                  <Plus size={14} />
                  {tr('添加门槛')}
                </button>
              </div>
              {gates.map((g, i) => (
                <GateInput
                  key={i}
                  gate={g}
                  i={i}
                  metrics={metrics}
                  reading={result.results[i]}
                  change={(next) => edit(gates.map((v, j) => (i === j ? next : v)))}
                  remove={() => edit(gates.filter((_, j) => i !== j))}
                />
              ))}
              {gates.length > 2 && gates.length < ruleLimits.gates && (
                <button type="button" className="btn sm" onClick={add}>
                  <Plus size={14} />
                  {tr('再添加一条')}
                </button>
              )}
              <ReplyChecksEditor
                checks={checks}
                onChange={(next) => {
                  setChecks(next)
                  announce('')
                  if (!conflict) warn('')
                }}
              />
              {!invalid && checks.length > 0 && <ReplyPreview report={r} checks={checks} />}
              <label className="field">
                {tr('修改原因')}
                <textarea
                  required
                  aria-label={tr('修改原因')}
                  value={note}
                  maxLength={ruleLimits.note}
                  rows={2}
                  placeholder={tr('说明为何修改规则，便于后续追溯')}
                  onChange={(e) => {
                    reason(e.target.value)
                    announce('')
                  }}
                />
              </label>
              {!invalid && (
                <Compare
                  before={
                    current && {
                      label: 'V' + head.seq + ' · ' + tr('当前发布版'),
                      gates: head.gates,
                      verdict: current,
                    }
                  }
                  after={{ label: tr('草稿预览'), gates, verdict: result }}
                />
              )}
            </div>
          )}
        </div>
        <footer className="er-row er-between">
          {tab === 'edit' && (
            <div className="er-info">
              {error ? (
                <span role="alert">{tr(error)}</span>
              ) : (
                <small>
                  {tr(
                    invalid || (!note.trim() ? '请填写修改原因。' : '发布会生成新版本，最多保留最近 50 版。'),
                  )}
                </small>
              )}
            </div>
          )}
          <div className="er-row er-end">
            {tab === 'edit' && conflict && (
              <button type="button" className="btn sm" disabled={pending} onClick={loadLatest}>
                {tr('更新发布版并保留草稿')}
              </button>
            )}
            <button type="button" className="btn" onClick={dismiss} disabled={pending}>
              {tr('关闭')}
            </button>
            {tab === 'edit' && (
              <button
                type="button"
                className="btn primary"
                disabled={pending || !!invalid || !note.trim() || conflict}
                onClick={publish}
              >
                {pending && <LoaderCircle size={15} className="spin" />}
                {tr('发布新版本')}
              </button>
            )}
          </div>
        </footer>
      </div>
      {record && head && (
        <SaveRecord
          report={r}
          version={head}
          close={() => save(false)}
          onSave={(next) => {
            update(next)
            save(false)
            if (next.versions[0]?.id !== base) {
              stale(true)
              warn('规则已有更新，请刷新后再发布')
            }
            go('records')
            announce('评测记录已保存')
          }}
        />
      )}
      {confirm && (
        <Modal title={tr('草稿尚未发布')} onClose={() => ask(undefined)} width={410}>
          <div className="er-stack">
            <p>
              {tr(
                confirm === 'discard' ? '关闭后将丢弃本次修改。' : '恢复会替换当前草稿，已发布版本不受影响。',
              )}
            </p>
            <div className="er-row er-end">
              <button className="btn" onClick={() => ask(undefined)}>
                {tr('取消')}
              </button>
              <button
                className="btn danger"
                onClick={() => (confirm === 'discard' ? close() : reset(confirm))}
              >
                {tr(confirm === 'discard' ? '丢弃修改' : '替换草稿')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </Modal>
  )
}

export function EvidenceRules({ report, onChange, example, go }: Props) {
  const tr = useT()
  const [history, update] = useState<RuleHistory>()
  const [tab, open] = useState<Tab>()
  const [saving, save] = useState(false)
  const [error, warn] = useState('')
  const [attempt, retry] = useState(0)
  const [pending, consume] = useVisitState<RuleReturn | undefined>('ev.ruleReturn', undefined)
  const [expired, markExpired] = useState(false)
  const latest = useRef(onChange)
  latest.current = onChange
  function done(data: RuleHistory) {
    update(data)
    latest.current(data)
  }
  useEffect(() => {
    const controller = new AbortController()
    warn('')
    api<RuleHistory>(
      '/evidence/rules',
      undefined,
      undefined,
      AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    )
      .then((data) => {
        if (!controller.signal.aborted) done(data)
      })
      .catch((e) => {
        if (!controller.signal.aborted) warn(e.message)
      })
    return () => controller.abort()
  }, [attempt])
  const head = history?.versions[0]
  const arrival = !example && pending ? resolveRuleReturn(report, head, pending) : undefined
  // The comparison takes its initial state on mount. Consume this one-shot
  // bookmark only after the rules request succeeded, including after a retry.
  useEffect(() => {
    if (!history || !pending) return
    markExpired(!arrival)
    consume(undefined)
  }, [history, pending, arrival, consume])
  const verdict = head ? judge(head.gates, report.metrics) : undefined
  return (
    <div className="panel er-bar">
      <div className="er-row">
        <SlidersHorizontal size={16} />
        <b>
          {tr('当前版本')}
          {head ? ' · V' + head.seq : ''}
        </b>
        {expired && <small role="status">{tr('批次、规则或样本关联已变化，请重新选择样本。')}</small>}
        {error ? (
          <span role="alert">{tr(error)}</span>
        ) : history ? (
          <Counts verdict={verdict} />
        ) : (
          <LoaderCircle size={15} className="spin" />
        )}
      </div>
      <div className="er-row">
        {error ? (
          <button type="button" className="btn sm" onClick={() => retry(attempt + 1)}>
            {tr('重试')}
          </button>
        ) : (
          <>
            {head && (
              <RuleCases
                arrival={arrival}
                onOpen={() => markExpired(false)}
                example={example}
                report={report}
                go={go}
                gates={head.gates}
                checks={head.checks}
                version={head}
              />
            )}
            {!example && !!head?.gates.length && (
              <button type="button" className="btn sm" onClick={() => save(true)}>
                <BookmarkPlus size={14} />
                {tr('保存本次评测')}
              </button>
            )}
            {!!history?.records.length && (
              <button
                type="button"
                className="btn sm"
                aria-label={tr('评测记录')}
                onClick={() => open('records')}
              >
                <History size={14} />
                {tr('评测记录')} {history.records.length}
              </button>
            )}
            <button
              type="button"
              data-edit-rules=""
              className="btn sm"
              disabled={!history}
              onClick={() => open('edit')}
            >
              {tr('评测规则')}
            </button>
          </>
        )}
      </div>
      {history && tab && (
        <Editor
          example={example}
          report={report}
          history={history}
          initial={tab}
          close={() => open(undefined)}
          update={done}
        />
      )}
      {saving && head && (
        <SaveRecord
          report={report}
          version={head}
          close={() => save(false)}
          onSave={(h) => {
            done(h)
            save(false)
            open('records')
            toast('评测记录已保存')
          }}
        />
      )}
    </div>
  )
}

function ReplyPreview({ report, checks }: { report: EvidenceReport; checks: ReplyCheck[] }) {
  const tr = useT()
  const rows = useMemo(
    () =>
      [report.a, report.b].map((samples) => {
        const replies = samples.filter((s) => s.data.reply?.trim()).slice(0, 100)
        const summary = { pass: 0, fail: 0, unknown: 0, skip: 0 }
        for (const s of replies) summary[replyVerdict(checkReply(checks, s))]++
        return summary
      }),
    [report, checks],
  )
  return (
    <div className="ev-note">
      <b>{tr('回复预检 · 每批前 100 条，不调用模型')}</b>
      {rows.slice(0, report.other ? 2 : 1).map((r, i) => (
        <p key={i}>
          {i ? 'B' : 'A'}　{tr('通过')} {r.pass}　{tr('未通过')} {r.fail}　{tr('待判定')} {r.unknown}　
          {tr('不适用')} {r.skip}
        </p>
      ))}
    </div>
  )
}
