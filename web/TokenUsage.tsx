import { ButtonGroup } from './ButtonGroup'
import { useEffect, useRef, useState } from 'react'
import { BarChart3, Building2, Info, RefreshCw } from 'lucide-react'
import type { TokenBucket, TokenScene, TokensReport as Report } from '../usage'
import { api } from './ui'
import { useT } from './i18n'
import './charts.css'
import './token-usage.css'

export const sceneLabels: Record<TokenScene, string> = {
  chat: '会话回复',
  copilot: '运营助手',
  evidence: '评测分析',
  prompt: '话术预览',
  exploration: '沙箱探索',
  training: '训练采样',
  other: '其他',
}
const periods = { 1: '今天', 7: '近 7 天', 30: '近 30 天', 90: '近 90 天' }
export type TokenFilters = { model: string; scene: TokenScene | ''; days: number; tenant: string }
export const initialFilters: TokenFilters = { model: '', scene: '', days: 7, tenant: '' }
const count = (n: number) => n.toLocaleString('en-US')
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })
const zero = {
  count: 0,
  total: 0,
  input: 0,
  output: 0,
  reported: 0,
  partial: 0,
  missing: 0,
  inputReported: 0,
  outputReported: 0,
  totalReported: 0,
  local: 0,
  mixed: 0,
  inputEstimated: 0,
  outputEstimated: 0,
  totalEstimated: 0,
}
type Volume = typeof zero
type Model = Pick<TokenBucket, 'id' | 'model'>
// A connection can serve several models over its lifetime. Keep its bare
// ID for the budget drill-down, and qualify the historical model choices.
export const modelVariant = (row: Model) => JSON.stringify([row.id, row.model])
export const matchesModel = (row: Model, value: string) =>
  !value || row.id === value || modelVariant(row) === value

export function usageLabels(rows: Model[], connections: Map<string, string>, allModels: string) {
  const variants = new Map<string, Set<string>>()
  for (const { id, model } of rows) {
    if (!variants.has(id)) variants.set(id, new Set())
    variants.get(id)!.add(model)
  }
  const labels = new Map(connections)
  for (const [id, models] of variants) {
    const alias = connections.get(id)
    const label = (model: string) => (alias && alias !== model ? alias + ' · ' + model : model)
    if (models.size === 1) {
      const [model] = models
      labels.set(id, id === 'personal-token-plan' && alias ? alias : label(model))
      continue
    }
    labels.set(id, (alias || id) + ' · ' + allModels)
    for (const model of models) labels.set(modelVariant({ id, model }), label(model))
  }
  return labels
}
const keys = Object.keys(zero) as (keyof Volume)[]
function sum(rows: Volume[]) {
  const total = { ...zero }
  for (const row of rows) for (const k of keys) total[k] += row[k]
  return total
}
function value(v: Volume, key: 'total' | 'input' | 'output') {
  if (!v.count) return '0'
  const estimated = v[`${key}Estimated`]
  const known = v[`${key}Reported`] + estimated
  if (
    !known &&
    (key !== 'total' || !(v.inputReported + v.outputReported + v.inputEstimated + v.outputEstimated))
  )
    return '—'
  return (estimated ? '≈ ' : known < v.count ? '≥ ' : '') + count(v[key])
}
function groups(rows: TokenBucket[], key: (r: TokenBucket) => string) {
  const grouped = new Map<string, TokenBucket[]>()
  for (const row of rows) {
    const id = key(row)
    const bucket = grouped.get(id)
    if (bucket) bucket.push(row)
    else grouped.set(id, [row])
  }
  return Array.from(grouped, ([id, list]) => ({ id, first: list[0], ...sum(list) }))
}
const byUsage = (a: Volume, b: Volume) => b.total - a.total || b.count - a.count
function modelLabel(model: string, tr: ReturnType<typeof useT>) {
  return model === '未记录' || model === '阿里云 Token Plan' ? tr(model) : model
}
function source(v: Volume) {
  if (v.local === v.count) return '全量估算'
  if (v.mixed === v.count) return '混合估算'
  if (v.local + v.mixed) return '含估算'
  if (v.missing === v.count) return '未上报'
  return v.partial + v.missing ? '上报不完整' : ''
}
// Do calendar arithmetic on the server's date, independent of browser time
// zone and DST changes. No client clock is involved in selecting a window.
export function dayOf(today: string, offset: number) {
  const date = new Date(today + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() + offset)
  return date.toISOString().slice(0, 10)
}

export function useTokenReport(latest: string | undefined, cross: boolean) {
  // Never reuse an aggregate response for the local drill-down, even for a
  // single paint while the new request is starting.
  const [snapshot, setSnapshot] = useState<{ cross: boolean; report: Report }>()
  const report = snapshot?.cross === cross ? snapshot.report : undefined
  const [revision, bump] = useState(0)
  const [loading, load] = useState(true)
  const [error, fail] = useState(false)
  useEffect(() => {
    function refresh() {
      if (!document.hidden) bump((n) => n + 1)
    }
    const timer = window.setInterval(refresh, 60000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    load(true)
    fail(false)
    api<Report>(
      cross ? '/usage/tokens?scope=all' : '/usage/tokens',
      undefined,
      'GET',
      AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
    )
      .then((next) => {
        if (!controller.signal.aborted) setSnapshot({ cross, report: next })
      })
      .catch(() => {
        if (!controller.signal.aborted) fail(true)
      })
      .finally(() => {
        if (!controller.signal.aborted) load(false)
      })
    return () => controller.abort()
  }, [revision, latest, cross])
  return { report, loading, error, refresh: () => bump((n) => n + 1) }
}

function Breakdown({ v }: { v: Volume }) {
  const base = Math.max(v.input + v.output, v.total, 1)
  return (
    <>
      <i className="tu-in" data-chart-tone="jade" style={{ flexGrow: v.input / base }} />
      <i className="tu-out" data-chart-tone="ocean" style={{ flexGrow: v.output / base }} />
      <i
        className="tu-rest"
        data-chart-tone="iris"
        style={{ flexGrow: Math.max(0, v.total - v.input - v.output) / base }}
      />
    </>
  )
}
function Trend({ rows, today, days }: { rows: TokenBucket[]; today: string; days: number }) {
  const tr = useT()
  const [pin, select] = useState('')
  const [hover, over] = useState('')
  const scroll = useRef<HTMLDivElement>(null)
  const data = new Map(groups(rows, (r) => r.day).map((d) => [d.id, d]))
  const values = Array.from({ length: days }, (_, i) => {
    const id = dayOf(today, i + 1 - days)
    return data.get(id) ?? { id, ...zero }
  })
  const focused = values.find((x) => x.id === pin) || values.findLast((x) => x.count > 0) || values.at(-1)!
  const current = values.find((x) => x.id === hover) || focused
  const max = Math.max(...values.map((x) => x.total))
  const peak = Math.max(2, Math.ceil(max / 2) * 2)
  const step = days > 30 ? 10 : days > 7 ? 5 : 1
  useEffect(() => {
    if (scroll.current) scroll.current.scrollLeft = scroll.current.scrollWidth
  }, [days, today])
  const describe = (v: typeof current) =>
    v.id +
    ' · ' +
    (v.count
      ? [
          'Token ' + value(v, 'total'),
          tr('输入') + ' ' + value(v, 'input'),
          tr('输出') + ' ' + value(v, 'output'),
          tr('模型调用量') + ' ' + count(v.count),
          tr('未上报') + ' ' + v.missing,
          tr('全量估算') + ' ' + v.local,
          tr('混合估算') + ' ' + v.mixed,
        ].join(' · ')
      : tr('无调用'))
  const unsplit = values.some((x) => x.total > x.input + x.output)
  return (
    <div className="tu-trend">
      <div className="ad-between">
        <h2>{tr('每日用量')}</h2>
        <div className="tu-legend">
          <span>
            <i className="tu-in" data-chart-tone="jade" />
            {tr('输入')}
          </span>
          <span>
            <i className="tu-out" data-chart-tone="ocean" />
            {tr('输出')}
          </span>
          {unsplit && (
            <span>
              <i className="tu-rest" data-chart-tone="iris" />
              {tr('未拆分')}
            </span>
          )}
        </div>
      </div>
      <div className="tu-plot">
        <div aria-hidden className="tu-axis">
          {max > 0 && [peak, peak / 2, 0].map((n) => <span key={n}>{compact.format(n)}</span>)}
        </div>
        <div ref={scroll} className="tu-scroll">
          <div
            className="tu-bars"
            style={{ minWidth: days > 30 ? days * 10 : days > 7 ? days * 16 : 0 }}
            onMouseLeave={() => over('')}
          >
            {values.map((v, i) => (
              <button
                key={v.id}
                type="button"
                aria-label={describe(v)}
                aria-pressed={current.id === v.id}
                title={describe(v)}
                tabIndex={v.id === focused.id ? 0 : -1}
                onMouseEnter={() => over(v.id)}
                onClick={() => select(v.id)}
                onFocus={() => {
                  over('')
                  select(v.id)
                }}
                onKeyDown={(e) => {
                  const next =
                    e.key === 'ArrowLeft'
                      ? i - 1
                      : e.key === 'ArrowRight'
                        ? i + 1
                        : e.key === 'Home'
                          ? 0
                          : e.key === 'End'
                            ? days - 1
                            : undefined
                  if (next === undefined) return
                  e.preventDefault()
                  const btn = e.currentTarget.parentElement?.children[next] as HTMLButtonElement | undefined
                  btn?.focus()
                }}
              >
                {v.total > 0 ? (
                  <span className="tu-bar" style={{ height: (v.total / peak) * 100 + '%' }}>
                    <Breakdown v={v} />
                  </span>
                ) : (
                  v.count > 0 && <i className={value(v, 'total') === '—' ? 'tu-unknown' : 'tu-zero'} />
                )}
                {(days === 7 || (days - i - 1) % step === 0) && (
                  <time dateTime={v.id}>{v.id.slice(5).replace('-', '/')}</time>
                )}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="tu-current" aria-live="polite">
        <b>{current.id}</b>
        {current.count ? (
          <>
            <strong>{value(current, 'total')} Token</strong>
            <span>
              {tr('输入')} {value(current, 'input')}
            </span>
            <span>
              {tr('输出')} {value(current, 'output')}
            </span>
            {source(current) && <em>{tr(source(current))}</em>}
          </>
        ) : (
          tr('无调用')
        )}
      </div>
    </div>
  )
}

function Aggregates({ rows, tenants }: { rows: TokenBucket[]; tenants: Map<string, string> }) {
  const tr = useT()
  const [limit, show] = useState(12)
  const list = groups(rows, (r) => JSON.stringify([r.tenantId, r.scene, r.model])).sort(byUsage)
  const headings = ['租户', '功能', '模型', '成功调用数', '输入 Token', '输出 Token', 'Token 总量', '含估算']
  return (
    <div className="tu-aggregates">
      <h2>
        {tr('跨租户汇总明细')} <small>{count(list.length)}</small>
      </h2>
      <div role="table" aria-label={tr('跨租户汇总明细')}>
        <div className="tu-aggregate-head" role="row">
          {headings.map((label) => (
            <b key={label} role="columnheader">
              {tr(label)}
            </b>
          ))}
        </div>
        {list.slice(0, limit).map((row) => {
          const first = row.first
          const fields = [
            tenants.get(first.tenantId!) || first.tenantId,
            tr(sceneLabels[first.scene]),
            modelLabel(first.model, tr),
            count(row.count),
            value(row, 'input'),
            value(row, 'output'),
            value(row, 'total'),
            count(row.local + row.mixed),
          ]
          return (
            <div className="tu-aggregate" role="row" key={row.id}>
              {fields.map((field, i) => (
                <span role="cell" key={headings[i]}>
                  <small>{tr(headings[i])}</small>
                  {field}
                </span>
              ))}
            </div>
          )
        })}
      </div>
      {list.length > limit && (
        <button className="btn sm" onClick={() => show(limit + 24)}>
          {tr('显示更多')}
        </button>
      )}
    </div>
  )
}
type Props = ReturnType<typeof useTokenReport> & {
  filters: TokenFilters
  change: (v: TokenFilters) => void
  names: Map<string, string>
  platform: boolean
}
export function TokenUsage({ report, loading, error, refresh, filters, change, names, platform }: Props) {
  const tr = useT()
  const { days, scene, model, tenant } = filters
  const cross = !!tenant
  // Prefix actual IDs, since a tenant can itself have the slug "all".
  const tenantId = tenant.startsWith('tenant:') ? tenant.slice(7) : ''
  const [by, group] = useState<'scene' | 'id' | 'tenant'>(cross ? 'tenant' : 'scene')
  const today = report?.today ?? ''
  const start = today ? dayOf(today, 1 - days) : ''
  const tenants = new Map(report?.tenants?.map((t) => [t.id, t.name + ' · ' + t.id]))
  if (tenantId && !tenants.has(tenantId)) tenants.set(tenantId, tenantId)
  const scoped = report?.rows.filter((r) => !tenantId || tenantId === r.tenantId) ?? []
  const modelKey = (r: TokenBucket) => {
    if (cross) return r.model
    const version = modelVariant(r)
    return names.has(version) ? version : r.id
  }
  const rows = scoped.filter(
    (r) =>
      r.day >= start &&
      r.day <= today &&
      (!scene || r.scene === scene) &&
      (!model || (cross ? r.model === model : matchesModel(r, model))),
  )
  const total = sum(rows)
  const options = new Map(cross ? undefined : names)
  for (const r of scoped) if (!options.has(modelKey(r))) options.set(modelKey(r), r.model)
  if (model && !options.has(model)) options.set(model, model)
  const split = groups(
    rows,
    by === 'scene' ? (r) => r.scene : by === 'tenant' ? (r) => r.tenantId! : modelKey,
  ).sort(byUsage)
  const selected = by === 'scene' ? scene : by === 'tenant' ? tenantId : model
  const filterTenant = (next: string) => change({ ...filters, tenant: next, model: '' })
  const reset = (period: number) => change({ ...initialFilters, days: period, tenant: cross ? 'all' : '' })
  return (
    <section className="panel ad-block tu-panel" aria-label={tr('Token 统计')}>
      <div className="tu-head">
        <h2>
          <BarChart3 size={18} />
          {tr('Token 统计')}
        </h2>
        <ButtonGroup variant="segment" className="ad-tabs" aria-label={tr('时间范围')}>
          {Object.entries(periods).map(([n, label]) => (
            <button
              key={n}
              aria-pressed={days === Number(n)}
              onClick={() => change({ ...filters, days: Number(n) })}
            >
              {tr(label)}
            </button>
          ))}
        </ButtonGroup>
        <div className="tu-select">
          {platform && (
            <select
              aria-label={tr('筛选租户')}
              title={tenantId ? tenants.get(tenantId) : tr(cross ? '全部租户' : '当前租户')}
              value={tenant}
              onChange={(e) => filterTenant(e.target.value)}
            >
              <option value="">{tr('当前租户')}</option>
              <option value="all">{tr('全部租户')}</option>
              {Array.from(tenants, ([id, label]) => (
                <option key={id} value={'tenant:' + id}>
                  {label}
                </option>
              ))}
            </select>
          )}
          <select
            aria-label={tr('筛选模型')}
            title={model ? modelLabel(options.get(model) ?? model, tr) : tr('全部模型')}
            value={model}
            onChange={(e) => change({ ...filters, model: e.target.value })}
          >
            <option value="">{tr('全部模型')}</option>
            {Array.from(options, ([id, label]) => (
              <option key={id} value={id}>
                {modelLabel(label, tr)}
              </option>
            ))}
          </select>
          <select
            aria-label={tr('筛选功能')}
            title={tr(scene ? sceneLabels[scene] : '全部功能')}
            value={scene}
            onChange={(e) => change({ ...filters, scene: e.target.value as TokenScene | '' })}
          >
            <option value="">{tr('全部功能')}</option>
            {Object.entries(sceneLabels).map(([id, label]) => (
              <option key={id} value={id}>
                {tr(label)}
              </option>
            ))}
          </select>
          <button
            className="icon-btn"
            disabled={loading}
            aria-label={tr('刷新统计')}
            title={tr('刷新统计')}
            onClick={refresh}
          >
            <RefreshCw size={15} />
          </button>
        </div>
      </div>
      {cross && (
        <div className="tu-scope">
          <Building2 size={16} />
          <span>{tr('仅展示聚合用量，同名模型已合并。调用明细、单价和预算仅限当前租户。')}</span>
          <button className="ad-link" onClick={() => filterTenant('')}>
            {tr('返回当前租户')}
          </button>
        </div>
      )}
      {error && (
        <div className="tu-error" role="alert">
          {tr(report ? '用量刷新失败，暂时显示上次数据。' : '无法加载 Token 统计。')}
          <button className="ad-link" onClick={refresh}>
            {tr('重试')}
          </button>
        </div>
      )}
      {!report ? (
        loading && (
          <p className="tu-empty" role="status">
            {tr('正在加载用量…')}
          </p>
        )
      ) : (
        <>
          <div className="tu-caption">
            <small>
              {start}
              {days > 1 && ' — ' + report.today} · {report.timeZone}
            </small>
            {(model || scene || tenantId) && (
              <button className="ad-link" onClick={() => reset(days)}>
                {tr('清除筛选')}
              </button>
            )}
          </div>
          <div className="tu-metrics">
            {[
              [tr('Token 总量'), value(total, 'total'), 'total'],
              [tr('输入 Token'), value(total, 'input'), 'input'],
              [tr('输出 Token'), value(total, 'output'), 'output'],
              [tr('成功调用数'), count(total.count), 'count'],
              [tr('含估算'), count(total.local + total.mixed), 'estimated'],
              [tr('未上报'), count(total.missing), 'missing'],
            ].map(([label, num, key]) => (
              <div key={key} data-token={key}>
                <span>{label}</span>
                <strong>{num}</strong>
              </div>
            ))}
          </div>
          {total.count ? (
            <>
              {total.missing + total.partial > 0 && (
                <p className="tu-warning">
                  <Info size={14} />
                  <span>
                    {tr('完整上报')} {count(total.reported)} · {tr('部分上报')} {count(total.partial)} ·{' '}
                    {tr('未上报')} {count(total.missing)}
                    {total.local + total.mixed > 0 && (
                      <span className="tu-sources">
                        {tr('全量估算')} {count(total.local)} · {tr('混合估算')} {count(total.mixed)}
                      </span>
                    )}
                    <small>{tr('≈ 含本地估算，≥ 为已知下限，— 为缺少数据。')}</small>
                  </span>
                </p>
              )}
              <div className="tu-body">
                <Trend key={JSON.stringify(filters)} rows={rows} today={report.today} days={days} />
                <div className="tu-split">
                  <div className="ad-between">
                    <h2>{tr('用量分布')}</h2>
                    <ButtonGroup variant="segment" className="ad-tabs">
                      {cross && (
                        <button aria-pressed={by === 'tenant'} onClick={() => group('tenant')}>
                          {tr('按租户')}
                        </button>
                      )}
                      <button aria-pressed={by === 'scene'} onClick={() => group('scene')}>
                        {tr('按功能')}
                      </button>
                      <button aria-pressed={by === 'id'} onClick={() => group('id')}>
                        {tr('按模型')}
                      </button>
                    </ButtonGroup>
                  </div>
                  <div className="tu-list">
                    {split.map((row) => {
                      const isActive = selected === row.id
                      const next = isActive ? '' : row.id
                      return (
                        <button
                          key={row.id}
                          aria-pressed={isActive}
                          onClick={() =>
                            change(
                              by === 'scene'
                                ? { ...filters, scene: next as TokenScene | '' }
                                : by === 'tenant'
                                  ? { ...filters, tenant: next ? 'tenant:' + next : 'all' }
                                  : { ...filters, model: next },
                            )
                          }
                        >
                          <span>
                            <b>
                              {by === 'scene'
                                ? tr(sceneLabels[row.id as TokenScene])
                                : by === 'tenant'
                                  ? tenants.get(row.id)
                                  : modelLabel(options.get(row.id) ?? row.id, tr)}
                            </b>
                            <strong>{value(row, 'total')}</strong>
                          </span>
                          <i>
                            <i style={{ width: (total.total ? row.total / total.total : 0) * 100 + '%' }}>
                              <Breakdown v={row} />
                            </i>
                          </i>
                          <span>
                            <small>
                              {row.count === 1 ? tr('1 次调用') : count(row.count) + ' ' + tr('次调用')}
                            </small>
                            {source(row) && <em>{tr(source(row))}</em>}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>
              {cross && <Aggregates key={JSON.stringify(filters)} rows={rows} tenants={tenants} />}
            </>
          ) : (
            <div className="tu-empty" role="status">
              <BarChart3 size={24} className="empty-icon" aria-hidden="true" />
              <b>{tr('所选范围内没有模型调用')}</b>
              {report.rows.length > 0 && (
                <button className="ad-link" onClick={() => reset(90)}>
                  {tr('查看近 90 天全部用量')}
                </button>
              )}
            </div>
          )}
        </>
      )}
      <p className="ad-hint tu-note">
        <Info size={14} />
        {tr('个人 Token Plan 配对计入用量。个人配对和本地估算的 Token 不计入成本与预算。')}
      </p>
    </section>
  )
}
