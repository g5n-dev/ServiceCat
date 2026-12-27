import { Dashboard } from './Dashboard'
import { durations, ranges, sources, matchesSession, carryFilter, type ReportFilter } from './DashboardFilter'
import { useT } from './i18n'
import { PeriodSelect } from './DateFields'
import { IntentDiscovery } from './IntentDiscovery'
import { estimate, modelUsage, tokenCounts, tokenScene } from '../usage'
import {
  TokenUsage,
  dayOf,
  initialFilters,
  sceneLabels,
  useTokenReport,
  matchesModel,
  modelVariant,
  usageLabels,
} from './TokenUsage'
import { navigateHash, useVisitState, currentDraft, openMessage, seedVisitState } from './navigation'
import { useEffect, useState, type ReactNode } from 'react'
import {
  ArrowUpRight,
  Bot,
  Building2,
  ChevronLeft,
  ChevronRight,
  CircleDollarSign,
  CloudUpload,
  FileClock,
  Funnel,
  Plus,
  Save,
  Search,
  ShieldCheck,
  Wallet,
} from 'lucide-react'
import type { Channel, Session, State, EventRecord } from '../shared'
import {
  api,
  Avatar,
  channels,
  ChannelIcon,
  Empty,
  format,
  Modal,
  stamp,
  Status,
  toast,
  tenantPrefix,
  type PageProps,
} from './ui'
import {
  buckets,
  costs,
  grouped,
  intentRows,
  question,
  reasonFor,
  type Source,
  type Bucket,
} from './adminData'
import { AccountManager } from './AccountManager'
import './admin.css'

type Settings = State['settings']
type Range = keyof typeof ranges
const palette = [
  'var(--accent)',
  'var(--blue)',
  'var(--orange)',
  'var(--violet)',
  'var(--muted)',
  'var(--secondary)',
]
const statuses: Record<Bucket, string> = {
  completed: '已完成',
  active: '处理中',
  failed: '执行失败',
  missed: '未承接',
  interrupted: '已打断',
  partial: '部分完成',
  uncertain: '待核实',
}
const share = (n: number, base: number) =>
  base ? ((100 * n) / base).toFixed(1).replace(/\.0$/, '') + '%' : '暂无'
const currency = (value: number) =>
  '¥' + value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 6 })
const count = (value: number) => value.toLocaleString('zh-CN')
function tokenLabel(events: EventRecord[]) {
  let known = 0
  let partial = false
  let measured = false
  let estimated = false
  for (const event of events) {
    const { input, output, total, estimated: fields } = tokenCounts(event)
    estimated ||= !!fields?.includes('total')
    known += total ?? (input ?? 0) + (output ?? 0)
    partial ||= total === null
    measured ||= total !== null || input !== null || output !== null
  }
  if (!measured && events.length) return '—'
  return (estimated ? '≈ ' : partial ? '≥ ' : '') + count(known)
}
function Link({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="ad-link" onClick={onClick}>
      {children}
      <ArrowUpRight size={14} />
    </button>
  )
}
function Heading({ title, aside }: { title: string; aside?: ReactNode }) {
  return (
    <div className="ad-between">
      <h2>{title}</h2>
      {aside}
    </div>
  )
}
function Pager({ page, onPage, pages }: { page: number; onPage: (page: number) => void; pages: number }) {
  const tr = useT()

  if (pages <= 1) return null
  return (
    <div className="ad-pager">
      <button
        className="icon-btn"
        disabled={!page}
        aria-label={tr('上一页')}
        onClick={() => onPage(page - 1)}
      >
        <ChevronLeft size={15} />
      </button>
      {page + 1} / {pages}
      <button
        className="icon-btn"
        disabled={page + 1 >= pages}
        aria-label={tr('下一页')}
        onClick={() => onPage(page + 1)}
      >
        <ChevronRight size={15} />
      </button>
    </div>
  )
}
function ReportHeader({
  title,
  summary,
  children,
}: {
  title: string
  summary: string
  children?: ReactNode
}) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        <p>{summary}</p>
      </div>
      {children}
    </header>
  )
}

export function Admin(props: PageProps) {
  const tr = useT()

  if ((props.page === 'settings' || props.page === 'billing') && props.user?.role !== 'admin')
    return <Empty>{tr('仅管理员可以查看此页面。')}</Empty>
  if (props.page === 'settings') return <SettingsPage {...props} />
  if (props.page === 'billing') return <Billing {...props} />
  if (props.page === 'insights' && props.sub === 'discovery') return <IntentDiscovery {...props} />
  return <Reports {...props} />
}

function Reports({ state, go, page, user }: PageProps) {
  const tr = useT()

  const overview = page === 'overview'
  const [filter, setFilter] = useVisitState<ReportFilter & { rangeChosen?: boolean }>('reports.filter', {
    range: 'hour',
    source: 'all',
    agent: '',
  })
  const { range, source, agent } = filter
  const setRange = (range: Range, initial = false) =>
    setFilter((prev) => (initial && prev.rangeChosen ? prev : { ...prev, range, rangeChosen: true }))
  const scopeKey = JSON.stringify([source, range, agent])
  const [time, update] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => update(Date.now()), 30000)
    return () => clearInterval(timer)
  }, [])
  const now = Math.max(time, state.sessions[0]?.updatedAt || 0)
  const cutoff = now - ranges[range]
  const matching = state.sessions.filter((s) => matchesSession(s, filter))
  const sessions = matching.filter((s) => s.updatedAt >= cutoff).sort((a, b) => b.updatedAt - a.updatedAt)
  const rows = overview ? [] : intentRows(matching, cutoff)
  const demoCount = overview
    ? sessions.filter((s) => s.demo).length
    : rows.filter((r) => r.session.demo).length
  return (
    <div className="page ad">
      <ReportHeader
        title={overview ? tr('运营概览') : tr('意图洞察')}
        summary={
          tr(overview ? '按最近活动时间统计会话' : '按意图产生时间统计，排除已撤销和临时假设') +
          (demoCount ? tr(' · 含 ') + demoCount + tr(' 条示例') : '')
        }
      >
        <div className="ad-filters">
          <label>
            <Funnel size={14} />
            <select
              value={source}
              aria-label={tr('数据来源')}
              onChange={(e) => setFilter({ ...filter, source: e.target.value as Source })}
            >
              {Object.entries(sources).map(([key, label]) => (
                <option key={key} value={key}>
                  {tr(label)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <Bot size={15} />
            <select
              value={agent}
              aria-label={tr('智能体筛选')}
              onChange={(e) => setFilter({ ...filter, agent: e.target.value })}
            >
              <option value="">{tr('全部智能体')}</option>
              {state.agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <PeriodSelect
            value={range}
            aria-label={tr('时间范围')}
            onChange={(e) => setRange(e.target.value as Range)}
          >
            {Object.entries(durations).map(([key, label]) => (
              <option key={key} value={key}>
                {tr(label)}
              </option>
            ))}
          </PeriodSelect>
          {!overview && (
            <button className="btn" onClick={() => go('insights', undefined, 'discovery')}>
              {tr('高频意图')} <ArrowUpRight size={14} />
            </button>
          )}
        </div>
      </ReportHeader>
      {overview && (
        <Dashboard
          {...{ user, go, state, range, matching, now, tokenLabel }}
          all={source === 'all' && !agent}
          change={setRange}
          filter={{ source, agent, range }}
        />
      )}
      {overview ? (
        <Overview
          key={scopeKey}
          scopeKey={scopeKey}
          filter={{ source, range, agent }}
          admin={user?.role === 'admin'}
          sessions={sessions}
          cutoff={cutoff}
          range={range}
          state={state}
          go={go}
        />
      ) : (
        <Insights key={scopeKey} scopeKey={scopeKey} rows={rows} state={state} go={go} />
      )}
    </div>
  )
}

type ReportProps = Pick<PageProps, 'go' | 'state'> & { scopeKey: string; rows: ReturnType<typeof intentRows> }
function Overview({
  scopeKey,
  filter,
  sessions,
  range,
  cutoff,
  state,
  go,
  admin,
}: Omit<ReportProps, 'rows'> & {
  filter: ReportFilter
  sessions: Session[]
  range: Range
  cutoff: number
  admin: boolean
}) {
  const tr = useT()

  const [channel, setChannel] = useVisitState<Channel | undefined>('overview.channel.' + scopeKey, undefined)
  const [slot, setSlot] = useVisitState<number | undefined>('overview.slot.' + scopeKey, undefined)
  const [hover, setHover] = useState<number>()
  const [page, setPage] = useVisitState('overview.page.' + scopeKey, 0)
  const channelsList = grouped(sessions, (s) => s.channel)
  const scoped = channel ? sessions.filter((s) => s.channel === channel) : sessions
  const created = scoped.filter((s) => s.createdAt >= cutoff)
  const handed = sessions.filter((s) => s.status === 'human')
  const sessionIds = new Set(sessions.map((s) => s.id))
  const tasks = state.tasks.filter((t) => sessionIds.has(t.sessionId) && t.updatedAt >= cutoff)
  const calls = state.events.filter(
    (e) =>
      sessionIds.has(e.sessionId) &&
      e.time >= cutoff &&
      e.type === 'model.completed' &&
      !e.data.personalPlan &&
      !e.data.sandbox,
  )
  const partitions = range === 'hour' ? 12 : range === 'day' ? 12 : range === 'week' ? 7 : 15
  const period = ranges[range] / partitions
  const indexFor = (t: number) => Math.min(partitions - 1, Math.floor((t - cutoff) / period))
  const segments = Array.from({ length: partitions }, (_, i) => {
    const start = cutoff + i * period
    const set = created.filter((s) => indexFor(s.createdAt) === i)
    const label = (t: number) =>
      period >= 86400000 ? new Date(t).getMonth() + 1 + '/' + new Date(t).getDate() : stamp(t)
    return { start: label(start), end: label(start + period), amount: set.length }
  })
  const max = Math.max(1, ...segments.map((bin) => bin.amount))
  const visible = slot === undefined ? scoped : created.filter((s) => indexFor(s.createdAt) === slot)
  function openRecent(id?: string) {
    go('sessions', id)
    const interval =
      slot === undefined
        ? undefined
        : {
            from: cutoff + slot * period,
            to: cutoff + (slot + 1) * period,
            name: segments[slot].start + ' – ' + segments[slot].end,
          }
    carryFilter({ ...filter, metric: 'recent', label: '最近会话', interval })
    if (channel) seedVisitState('inbox.channel', channel)
  }
  function openCalls(label: string) {
    go('trace', undefined, 'system')
    carryFilter({ ...filter, metric: 'sessionCalls', label })
  }
  const at = hover ?? slot
  const summary =
    at === undefined
      ? tr(durations[range]) + tr('新增 {n} 次').replace('{n}', String(created.length))
      : segments[at].start +
        tr(' 至 ') +
        segments[at].end +
        tr(' 新增 {n} 次').replace('{n}', String(segments[at].amount))
  const current = Math.min(page, Math.max(0, Math.ceil(visible.length / 6) - 1))
  return (
    <div className="ad-stack">
      <div className="ad-grid">
        <section className="panel ad-block">
          <Heading title={tr('新增会话')} aside={<span className="ad-hint">{summary}</span>} />
          {created.length ? (
            <div className="ad-plot">
              <div className="ad-gridlines">
                {[max, Math.floor(max / 2), 0]
                  .filter((v, i, all) => all.indexOf(v) === i)
                  .map((n) => (
                    <span key={n} style={{ bottom: (100 * n) / max + '%' }}>
                      {n}
                    </span>
                  ))}
              </div>
              <div className="ad-bars" onMouseLeave={() => setHover(undefined)}>
                {segments.map((bin, i) => (
                  <button
                    key={i}
                    aria-pressed={slot === i}
                    aria-label={bin.start + tr(' 至 ') + bin.end + tr(' 新增 ') + bin.amount + tr(' 次')}
                    onMouseEnter={() => setHover(i)}
                    onFocus={() => setHover(i)}
                    onBlur={() => setHover(undefined)}
                    onClick={() => {
                      setSlot(slot === i ? undefined : i)
                      setPage(0)
                    }}
                  >
                    <span style={{ height: (100 * bin.amount) / max + '%' }}>
                      {!!bin.amount && <small>{bin.amount}</small>}
                    </span>
                    <time>{bin.start}</time>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <Empty>{tr('所选时间内暂无新增会话')}</Empty>
          )}
        </section>
        <section className="panel ad-block">
          <Heading
            title={tr('会话渠道')}
            aside={
              channel ? (
                <button
                  className="ad-link"
                  onClick={() => {
                    setChannel(undefined)
                    setSlot(undefined)
                    setPage(0)
                  }}
                >
                  {tr('清除筛选')}
                </button>
              ) : (
                <span className="ad-hint">
                  {tr('共')} {sessions.length} {tr('次')}
                </span>
              )
            }
          />
          <div className="ad-stripe">
            {channelsList.map(([key, list], i) => (
              <i key={key} style={{ width: share(list.length, sessions.length), background: palette[i] }} />
            ))}
          </div>
          <div className="ad-legend">
            {channelsList.map(([key, list], i) => (
              <button
                key={key}
                aria-pressed={channel === key}
                onClick={() => {
                  setChannel(channel === key ? undefined : (key as Channel))
                  setSlot(undefined)
                  setPage(0)
                }}
              >
                <i style={{ background: palette[i] }} />
                {tr(channels[key as Channel])}
                <b>{list.length}</b>
                <small>{share(list.length, sessions.length)}</small>
              </button>
            ))}
          </div>
          {!sessions.length && <Empty>{tr('暂无渠道数据')}</Empty>}
        </section>
      </div>
      <div className="ad-grid">
        <section className="panel ad-block">
          <Heading
            title={
              channel || slot !== undefined ? tr('筛选结果 · ') + visible.length + tr(' 次') : tr('最近会话')
            }
            aside={
              channel || slot !== undefined ? (
                <button
                  className="ad-link"
                  onClick={() => {
                    setSlot(undefined)
                    setChannel(undefined)
                    setPage(0)
                  }}
                >
                  {tr('清除筛选')}
                </button>
              ) : (
                <Link onClick={() => openRecent()}>{tr('实时会话')}</Link>
              )
            }
          />
          <div className="ad-records">
            {visible.slice(current * 6, current * 6 + 6).map((s) => (
              <button className="ad-session" key={s.id} onClick={() => openRecent(s.id)}>
                <span>
                  <Avatar s={s} size={30} />
                  <b className="ellipsis">{s.name}</b>
                  {s.simulation?.sandbox && <small>{tr('沙盒')}</small>}{' '}
                  {s.demo && <small>{tr('示例')}</small>}
                </span>
                <span>
                  <ChannelIcon channel={s.channel} />
                  {tr(channels[s.channel])}
                </span>
                <span>
                  <Status value={s.status} />
                </span>
                <time title={format(s.updatedAt)}>{stamp(s.updatedAt)}</time>
              </button>
            ))}
          </div>
          {!visible.length && <Empty>{tr('没有符合筛选条件的会话')}</Empty>}
          <Pager page={current} onPage={setPage} pages={Math.ceil(visible.length / 6)} />
        </section>
        <section className="panel ad-block">
          <Heading title={tr('服务质量')} aside={<Link onClick={() => go('trace')}>{tr('查看追踪')}</Link>} />
          <div className="ad-quality">
            <button
              onClick={() => {
                go('executions')
                carryFilter({ ...filter, metric: 'tasks', label: '任务成功率' })
              }}
            >
              {tr('任务成功率')}
              <strong>{tr(share(tasks.filter((t) => t.status === 'completed').length, tasks.length))}</strong>
            </button>
            <button
              onClick={() => {
                go('sessions', handed[0]?.id, 'human')
                carryFilter({ ...filter, metric: 'handoff', label: '人工接待占比' })
              }}
            >
              {tr('人工接待占比')}
              <strong>{tr(share(handed.length, sessions.length))}</strong>
            </button>
            <button onClick={() => openCalls('会话内成功调用')}>
              {tr('会话内成功调用')}
              <strong>
                {count(calls.length)} {tr('次')}
              </strong>
            </button>
            {admin ? (
              <button onClick={() => openCalls('会话内 Token 用量')}>
                {tr('会话内 Token 用量')}
                <strong>{calls.length ? tokenLabel(calls) : '—'}</strong>
              </button>
            ) : (
              <button onClick={() => go('quality', undefined, 'cases')}>
                {tr('未关闭 Badcase')}
                <strong>{(state.badCases ?? []).filter((b) => b.status !== 'closed').length}</strong>
              </button>
            )}
          </div>
          <p className="ad-hint">
            {tr('任务成功率按所选会话内、本时段更新过的全部任务计算，包含未结束的任务。')}
          </p>
        </section>
      </div>
    </div>
  )
}

function Insights({ state, rows, go, scopeKey }: ReportProps) {
  const tr = useT()

  const [filter, setFilter] = useVisitState<Bucket | 'all'>(
    'insights.bucket.' + scopeKey,
    () => currentDraft<Bucket | 'all'>('insights.initial') ?? 'missed',
  )
  const [cause, setCause] = useVisitState('insights.cause.' + scopeKey, '')
  const [q, setQ] = useVisitState('insights.search.' + scopeKey, '')
  const [page, setPage] = useVisitState('insights.page.' + scopeKey, 0)
  const missed = rows.filter((r) => r.bucket === 'missed')
  const causes = grouped(missed, (r) => reasonFor(r.intent))
  const totals = buckets.map((key, i) => ({
    key,
    label: tr(statuses[key]),
    size: rows.filter((r) => r.bucket === key).length,
    color: [palette[0], palette[1], 'var(--red)', palette[2], palette[3], 'var(--orange)', 'var(--muted)'][i],
  }))
  const complete = totals[0].size
  let used = 0
  const ring = totals
    .map((t) => {
      const start = used
      used += (100 * t.size) / (rows.length || 1)
      return t.color + ' ' + start + '% ' + used + '%'
    })
    .join(',')
  const query = q.trim().toLowerCase()
  const list = rows.filter(
    (r) =>
      (filter === 'all' || r.bucket === filter) &&
      (!cause || reasonFor(r.intent) === cause) &&
      (!query ||
        [r.session.name, r.intent.type, question(r.session, r.intent), r.intent.reason]
          .join(' ')
          .toLowerCase()
          .includes(query)),
  )
  const current = Math.min(page, Math.max(0, Math.ceil(list.length / 8) - 1))
  function choose(key: Bucket | 'all', reason = '') {
    setFilter(key)
    setCause(reason)
    setPage(0)
  }
  return (
    <div className="ad-stack">
      <div className="ad-grid ad-insight-grid">
        <section className="panel ad-block">
          <Heading
            title={tr('意图承接')}
            aside={
              <span className="ad-hint">
                {tr('共')} {rows.length} {tr('条')}
              </span>
            }
          />
          <div className="ad-ring-layout">
            <button
              className="ad-ring"
              aria-label={tr('查看全部意图')}
              onClick={() => choose('all')}
              style={{ background: rows.length ? 'conic-gradient(' + ring + ')' : 'var(--line)' }}
            >
              <span>
                <b>{tr(share(rows.length - missed.length, rows.length))}</b>
                <small>{tr('承接率')}</small>
              </span>
            </button>
            <div className="ad-legend">
              {totals.map((t) => (
                <button key={t.key} aria-pressed={filter === t.key} onClick={() => choose(t.key)}>
                  <i style={{ background: t.color }} />
                  {t.label}
                  <b>{t.size}</b>
                  <small>{tr(share(t.size, rows.length))}</small>
                </button>
              ))}
            </div>
          </div>
          <p className="ad-hint">
            {tr('已承接包括处理中、待核实、已打断、部分完成、已完成和执行失败。全部意图完成率为')}{' '}
            {tr(share(complete, rows.length))}
            {tr('。')}
          </p>
        </section>
        <section className="panel ad-block">
          <Heading
            title={tr('未承接归因')}
            aside={
              <span className="ad-hint">
                {missed.length} {tr('条')}
              </span>
            }
          />
          <div className="ad-causes">
            {causes.map(([name, items]) => (
              <button
                key={tr(name)}
                aria-pressed={cause === name}
                onClick={() => choose('missed', cause === name ? '' : name)}
              >
                <span>
                  {tr(name)}
                  <b>
                    {items.length} {tr('条')}
                  </b>
                  <small>{share(items.length, missed.length)}</small>
                </span>
                <i>
                  <i style={{ width: share(items.length, missed.length) }} />
                </i>
              </button>
            ))}
          </div>
          {!causes.length && <Empty>{tr('暂无未承接意图')}</Empty>}
        </section>
      </div>
      <section className="panel ad-block">
        <Heading
          title={tr(cause || '意图明细')}
          aside={
            <span className="row">
              <Link onClick={() => go('quality', undefined, 'metrics')}>{tr('轮次观测')}</Link>
              <Link onClick={() => go('intents')}>{tr('管理意图')}</Link>
            </span>
          }
        />
        <div className="ad-tools">
          <div className="ad-tabs">
            <button aria-pressed={filter === 'all'} onClick={() => choose('all')}>
              {tr('全部')}
            </button>
            {totals.map((t) => (
              <button aria-pressed={filter === t.key} key={t.key} onClick={() => choose(t.key)}>
                {t.label}
              </button>
            ))}
          </div>
          <label>
            <Search size={15} />
            <input
              type="search"
              placeholder={tr('搜索客户、意图或原话')}
              value={q}
              onChange={(e) => {
                setQ(e.target.value)
                setPage(0)
              }}
            />
          </label>
        </div>
        <div className="ad-records">
          {list.slice(current * 8, current * 8 + 8).map(({ intent, session }) => {
            const mapped = state.rules.find((r) => r.type === intent.type)
            const message = session.messages.find((m) => m.id === intent.messageId)?.id
            const openSource = () => (message ? openMessage(session.id, message) : go('sessions', session.id))
            return (
              <article key={intent.id} className="ad-intent">
                <button
                  className="ad-person"
                  title={tr(message ? '定位原话' : '查看会话')}
                  onClick={openSource}
                >
                  <Avatar s={session} size={31} />
                  <span>
                    <b>
                      {session.name}
                      {session.simulation?.sandbox && ' · ' + tr('沙盒')}
                      {session.demo && tr(' · 示例')}
                    </b>
                    <small>{format(intent.createdAt)}</small>
                  </span>
                </button>
                <button
                  className="ad-question"
                  title={tr(message ? '查看轮次' : '查看链路')}
                  onClick={() => (message ? go('quality', message, 'metrics') : go('trace', session.id))}
                >
                  <span>{question(session, intent) || tr('无文字输入')}</span>
                  <small>
                    {mapped?.name || intent.type} ·{' '}
                    {(intent.reason && tr(intent.reason)) ||
                      (['blocked', 'missing', 'failed', 'unknown'].includes(intent.status)
                        ? tr(reasonFor(intent))
                        : intent.type)}
                  </small>
                </button>
                <span>
                  <Status value={intent.status} />
                </span>
                <button className="btn sm" onClick={() => go('intents', mapped?.id || 'new.' + intent.id)}>
                  {mapped ? (
                    <>
                      <ArrowUpRight size={13} />
                      {tr('查看规则')}
                    </>
                  ) : (
                    <>
                      <Plus size={13} />
                      {tr('新建规则')}
                    </>
                  )}
                </button>
              </article>
            )
          })}
        </div>
        {!list.length && <Empty>{tr('没有符合条件的意图')}</Empty>}
        <Pager page={current} onPage={setPage} pages={Math.ceil(list.length / 8)} />
      </section>
    </div>
  )
}

function useSettingsSave(state: State) {
  const tr = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function save(changes: Partial<Settings>, close?: () => void) {
    if (busy) return
    if (
      changes.retentionDays &&
      changes.retentionDays < state.settings.retentionDays &&
      !confirm(tr('缩短留存期会立即清理超期事件，无法撤销。确认保存吗？'))
    )
      return
    setBusy(true)
    setError('')
    try {
      await api('/settings', changes)
      toast('工作空间设置已更新')
      close?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }
  return {
    busy,
    save,
    alert: error && (
      <p className="ad-error" role="alert">
        {tr(error)}
      </p>
    ),
  }
}

function Billing({ state, go, user }: PageProps) {
  const tr = useT()

  const { events, settings } = state
  const [edit, setEdit] = useState(false)
  const platform = user?.role === 'admin' && !tenantPrefix
  const [saved, setFilters] = useVisitState('usage.filters', initialFilters)
  const filters = platform || !saved.tenant ? saved : initialFilters
  const cross = !!filters.tenant
  const target = filters.model
  const [page, setPage] = useState(0)
  const calls = events.filter((e) => e.type === 'model.completed')
  const groups = state.modelUsage ?? []
  const total = estimate(groups, settings)
  const ratio = settings.budget ? total.total / settings.budget : 0
  const usage = useTokenReport(calls.at(-1)?.id, cross)
  const report = usage.report
  const from = report ? dayOf(report.today, 1 - filters.days) : ''
  const calendar = report && new Intl.DateTimeFormat('sv-SE', { timeZone: report.timeZone })
  const change = (next: typeof filters) => {
    setFilters(next)
    setPage(0)
  }
  const setTarget = (model: string) => change({ ...filters, model })
  const connections = new Map<string, string>()
  if (calls.some((e) => e.data.personalPlan === true))
    connections.set('personal-token-plan', tr('阿里云 Token Plan'))
  for (const model of state.models) if (model.kind === 'chat') connections.set(model.id, model.name)
  const localRows = cross ? [] : (report?.rows ?? [])
  const historical = (id: string) => tr('历史配置') + ' · ' + id.slice(0, 8)
  // A deleted connection's lifetime total may cover models no longer in
  // the 90-day window. Never label that budget with the last model used.
  for (const { id, model } of [...groups, ...localRows]) {
    if (!connections.has(id))
      connections.set(
        id,
        id === 'personal-token-plan' ? tr('阿里云 Token Plan') : id === model ? id : historical(id),
      )
  }
  const names = usageLabels(localRows, connections, tr('全部模型'))
  const windowCounts = new Map<string, number>()
  for (const row of localRows) windowCounts.set(row.id, (windowCounts.get(row.id) ?? 0) + row.count)
  if (!cross && target && !names.has(target)) {
    // A saved model filter may have aged out while visiting a different page.
    let label = historical(target)
    if (target.startsWith('[')) {
      try {
        const variant = JSON.parse(target)
        if (Array.isArray(variant) && variant.length === 2 && variant.every((v) => typeof v === 'string'))
          label = (connections.get(variant[0]) || historical(variant[0])) + ' · ' + variant[1]
      } catch {
        // Older filters can be plain model names.
      }
    }
    names.set(target, label)
  }
  const callName = (e: EventRecord) => {
    const row = modelUsage(e)
    return names.get(modelVariant(row)) || names.get(row.id) || row.model
  }
  const relevant = cross
    ? []
    : calls
        .filter((e) => {
          if (
            (target && !matchesModel(modelUsage(e), target)) ||
            (filters.scene && tokenScene(e) !== filters.scene)
          )
            return false
          if (!calendar || !report) return false
          const date = calendar.format(e.time)
          return date >= from && date <= report.today
        })
        .reverse()
  const current = Math.min(page, Math.max(0, Math.ceil(relevant.length / 8) - 1))
  return (
    <div className="page ad">
      <ReportHeader
        title={tr('用量与成本')}
        summary={tr(
          cross
            ? '按租户、功能和模型汇总 Token 用量。'
            : '按日查看 Token 用量，按当前单价估算工作空间累计成本。',
        )}
      >
        {!cross && (
          <button className="btn primary" onClick={() => setEdit(true)}>
            <Wallet size={16} />
            {tr('设置单价与预算')}
          </button>
        )}
      </ReportHeader>
      <div className="ad-stack">
        <TokenUsage
          key={cross ? 'cross' : 'local'}
          platform={platform}
          {...usage}
          names={names}
          filters={filters}
          change={change}
        />
        {!cross && (
          <div className="ad-grid">
            <section className="panel ad-block">
              <Heading
                title={target ? names.get(target) + tr(' · 调用明细') : tr('调用明细')}
                aside={
                  target && (
                    <button
                      className="ad-link"
                      onClick={() => {
                        setTarget('')
                        setPage(0)
                      }}
                    >
                      {tr('全部模型')}
                    </button>
                  )
                }
              />
              <small>{tr('受上方筛选条件限制，仅显示最近 3,000 条事件内的记录。')}</small>
              <div className="ad-records">
                {relevant.slice(current * 8, current * 8 + 8).map((e) => {
                  const c = costs([e], settings)
                  const usage = tokenCounts(e)
                  const isPersonal = e.data.personalPlan === true
                  const reported = (key: 'input' | 'output') =>
                    usage[key] !== null && !usage.estimated?.includes(key)
                  const priced = reported('input') || reported('output')
                  const detail = (key: 'input' | 'output') =>
                    usage[key] === null
                      ? '—'
                      : (usage.estimated?.includes(key) ? '≈ ' : '') + count(usage[key])
                  const status = isPersonal
                    ? '个人配对 · 预算外'
                    : usage.estimated?.length
                      ? priced || !usage.estimated.includes('total')
                        ? '混合估算'
                        : '全量估算'
                      : usage.input === null && usage.output === null && usage.total === null
                        ? '未上报'
                        : usage.input === null || usage.output === null
                          ? '部分上报'
                          : ''
                  const label = tr(sceneLabels[tokenScene(e)])
                  const s = state.sessions.find((s) => s.id === e.sessionId)
                  return (
                    <button
                      className="ad-call"
                      key={e.id}
                      disabled={!s}
                      onClick={() =>
                        s &&
                        navigateHash(
                          'trace/' + encodeURIComponent(s.id) + '?view=apm&node=' + encodeURIComponent(e.id),
                        )
                      }
                    >
                      <span>
                        <b>{callName(e)}</b>
                        <small>
                          {s?.demo && tr('示例 · ')}
                          {s?.name ? s.name + ' · ' : ''}
                          {label} · {format(e.time)}
                        </small>
                      </span>
                      <span>
                        {tr('输入')} {detail('input')}
                        <small>
                          {tr('输出')} {detail('output')}
                        </small>
                      </span>
                      <span>
                        <b>{tokenLabel([e])} Token</b>
                        {!isPersonal && priced && <small>{currency(c.total)}</small>}
                        {status && <small className="tu-partial">{tr(status)}</small>}
                      </span>
                      {s && <ChevronRight size={15} />}
                    </button>
                  )
                })}
              </div>
              {!!report && !relevant.length && <Empty>{tr('当前事件窗口内没有调用明细')}</Empty>}
              <Pager page={current} onPage={setPage} pages={Math.ceil(relevant.length / 8)} />
            </section>
            <section className="panel ad-block tu-budget">
              <Heading
                title={tr('累计成本与预算')}
                aside={<Link onClick={() => go('models')}>{tr('模型接入')}</Link>}
              />
              <div className="ad-bill-stats tu-cost">
                {[
                  [
                    tr('预估成本'),
                    total.count && !total.input && !total.output ? '—' : currency(total.total),
                  ],
                  [tr('成功调用数'), count(total.count)],
                ].map(([k, v]) => (
                  <span key={k}>
                    <small>{k}</small>
                    <strong>{v}</strong>
                  </span>
                ))}
              </div>
              <div className="ad-between">
                <b>{settings.budget ? tr('预算 ') + currency(settings.budget) : tr('未设置预算限制')}</b>
                <span className={ratio >= 1 ? 'ad-error' : 'ad-hint'}>
                  {settings.budget
                    ? (ratio >= 1 ? tr('已达到预算 · ') : '') + share(total.total, settings.budget)
                    : tr('按每百万 Token 计价')}
                </span>
              </div>
              {settings.budget > 0 && (
                <div className={'ad-budget' + (ratio >= 1 ? ' exceeded' : '')}>
                  <i style={{ width: Math.min(100, ratio * 100) + '%' }} />
                </div>
              )}
              <p className="ad-hint ad-pricing">
                {tr('输入')} {currency(settings.inputPrice)} {tr('/ 百万 · 输出')}{' '}
                {currency(settings.outputPrice)}{' '}
                {tr('/ 百万。仅按已上报的输入与输出计费，未拆分或缺失的用量不参与估算。')}{' '}
                {tr('累计成本不随筛选变化，不含语音、外部业务接口和电话费用。实际费用以供应商账单为准。')}
              </p>
              <div className="tu-models">
                <h2>{tr('按模型配置查看')}</h2>
              </div>
              <div className="ad-quality">
                {groups.map((row) => {
                  const key = row.id
                  const label = windowCounts.get(key) === row.count ? names.get(key) : connections.get(key)
                  return (
                    <button
                      key={key}
                      aria-pressed={key === target}
                      onClick={() => {
                        setTarget(key === target ? '' : key)
                        setPage(0)
                      }}
                    >
                      <span>
                        {label === '未记录' ? tr('未记录') : label}
                        <small>
                          {row.count === 1 ? (
                            tr('1 次调用')
                          ) : (
                            <>
                              {row.count} {tr('次调用')}
                            </>
                          )}
                        </small>
                      </span>
                      <strong>
                        {row.count && !row.input && !row.output
                          ? '—'
                          : currency(estimate([row], settings).total)}
                      </strong>
                    </button>
                  )
                })}
              </div>
              {!groups.length && (
                <p className="ad-hint">{tr('配置模型并发起会话后，这里会显示各模型的成本。')}</p>
              )}
            </section>
          </div>
        )}
      </div>
      {!cross && edit && <BudgetForm state={state} onClose={() => setEdit(false)} />}
    </div>
  )
}

function BudgetForm({ state, onClose }: { state: State; onClose: () => void }) {
  const tr = useT()

  const { budget, inputPrice, outputPrice } = state.settings
  const [draft, setDraft] = useState({
    budget: String(budget),
    inputPrice: String(inputPrice),
    outputPrice: String(outputPrice),
  })
  const values = {
    budget: Number(draft.budget),
    inputPrice: Number(draft.inputPrice),
    outputPrice: Number(draft.outputPrice),
  }
  const complete = Object.values(draft).every((field) => field !== '')
  const { save, busy, alert } = useSettingsSave(state)
  return (
    <Modal title={tr('单价与预算')} width={455} onClose={onClose}>
      <form
        className="ad ad-stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (complete) save(values, onClose)
        }}
      >
        {(
          [
            ['inputPrice', tr('输入单价（元 / 百万 Token）')],
            ['outputPrice', tr('输出单价（元 / 百万 Token）')],
            ['budget', tr('工作空间预算（元）')],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="field">
            {tr(label)}
            <input
              required
              type="number"
              min={0}
              step="any"
              value={draft[key]}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
            />
          </label>
        ))}
        <p className="ad-hint">
          {tr(
            '所有对话模型共用单价。预算设为 0\n          表示不限。达到预算后将拦截新的对话模型调用，已开始的调用仍可能产生费用。调价会按新单价重新计算累计成本。',
          )}
        </p>
        <p>
          {tr('按新单价估算当前成本')}{' '}
          <b>{complete ? currency(estimate(state.modelUsage || [], values).total) : '—'}</b>
        </p>
        {alert}
        <div className="ad-bottom">
          <button type="button" className="btn" onClick={onClose}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={busy || !complete}>
            <Save size={15} />
            {tr('保存设置')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function WorkspaceForm({ state }: Pick<PageProps, 'state'>) {
  const tr = useT()
  const { workspace, operator, retentionDays } = state.settings
  const [draft, setDraft] = useVisitState<
    Partial<Record<'workspace' | 'operator' | 'retentionDays', string>>
  >('settings.draft', {})
  const { save, busy, alert } = useSettingsSave(state)
  function update(key: 'workspace' | 'operator' | 'retentionDays', value: string) {
    setDraft((previous) => {
      const next = { ...previous, [key]: value }
      if (value === String(state.settings[key])) delete next[key]
      return next
    })
  }
  const values = { workspace, operator, retentionDays, ...draft }
  const days = Number(values.retentionDays)
  // A visit can outlive a concurrent change to an unrelated setting.
  const changes = {
    ...(values.workspace !== workspace && { workspace: values.workspace }),
    ...(values.operator !== operator && { operator: values.operator }),
    ...(days !== retentionDays && { retentionDays: days }),
  }
  const edited = Object.keys(changes).length > 0
  return (
    <form
      className="panel ad-block ad-stack"
      onSubmit={(e) => {
        e.preventDefault()
        save(changes, () => setDraft({}))
      }}
    >
      <h2>
        <Building2 size={17} />
        {tr('工作空间')}
      </h2>
      <label className="field">
        {tr('工作空间名称')}
        <input
          disabled={busy}
          required
          maxLength={100}
          value={values.workspace}
          onChange={(e) => update('workspace', e.target.value)}
        />
      </label>
      <label className="field">
        {tr('操作员名称')}
        <input
          disabled={busy}
          required
          maxLength={100}
          value={values.operator}
          onChange={(e) => update('operator', e.target.value)}
        />
      </label>
      <label className="field">
        {tr('事件留存天数')}
        <input
          disabled={busy}
          type="number"
          min={1}
          max={3650}
          required
          value={values.retentionDays}
          onChange={(e) => update('retentionDays', e.target.value)}
        />
      </label>
      <p className="ad-hint">
        {tr('启动服务或保存设置时清理超期事件，包含运行追踪和配置审计。会话、消息与任务记录单独保留。')}
      </p>
      {alert}
      <div className="ad-bottom">
        <button className="btn" type="button" disabled={busy || !edited} onClick={() => setDraft({})}>
          {tr('重置')}
        </button>
        <button
          className="btn primary"
          disabled={
            !edited ||
            busy ||
            !values.workspace.trim() ||
            !values.operator.trim() ||
            !Number.isInteger(days) ||
            days < 1 ||
            days > 3650
          }
        >
          <Save size={15} />
          {tr('保存设置')}
        </button>
      </div>
    </form>
  )
}

function AuditPanel({
  state,
  go,
  dedicated = false,
}: Pick<PageProps, 'state' | 'go'> & { dedicated?: boolean }) {
  const tr = useT()
  const [query, search] = useVisitState('settings.audit.search', '')
  const [page, setPage] = useVisitState(dedicated ? 'settings.audit.page' : 'settings.summary.page', 0)
  const needle = dedicated ? query.trim().toLowerCase() : ''
  const events = state.events
    .filter(
      (e) =>
        (e.type.startsWith('config.') || !e.sessionId) &&
        (!needle ||
          [e.type, e.data.operator || tr('系统'), e.data.key, e.id].some((value) =>
            String(value ?? '')
              .toLowerCase()
              .includes(needle),
          )),
    )
    .reverse()
  const size = dedicated ? 15 : 8
  const pages = Math.ceil(events.length / size)
  const current = Math.min(page, Math.max(0, pages - 1))
  return (
    <section className="panel ad-block">
      <Heading
        title={dedicated ? tr('审计记录') : tr('操作审计')}
        aside={<Link onClick={() => go('trace', 'workspace')}>{tr('工作区追踪')}</Link>}
      />
      {dedicated && (
        <div className="ad-audit-tools">
          <input
            type="search"
            aria-label={tr('搜索事件、操作员或编号')}
            placeholder={tr('搜索事件、操作员或编号')}
            value={query}
            onChange={(e) => {
              search(e.target.value)
              setPage(0)
            }}
          />
          <span className="muted" role="status">
            {tr('匹配记录')} · {events.length}
          </span>
        </div>
      )}
      <div className="ad-records">
        {events.slice(current * size, current * size + size).map((e) => (
          <button className="ad-audit" key={e.id} onClick={() => go('trace', e.id)}>
            <FileClock size={16} />
            <span>
              <code>{e.type}</code>
              <small>
                {String(e.data.operator || tr('系统'))}
                {e.data.key ? ' · ' + String(e.data.key) : ''}
              </small>
            </span>
            <time>{format(e.time)}</time>
          </button>
        ))}
      </div>
      {!events.length && <Empty>{tr(needle ? '没有匹配的审计记录' : '尚无工作空间操作记录')}</Empty>}
      <Pager page={current} onPage={setPage} pages={pages} />
    </section>
  )
}

function SettingsPage({ state, go, user, sub }: PageProps) {
  const tr = useT()
  const section = sub === 'accounts' || sub === 'workspace' || sub === 'audit' ? sub : 'overview'
  const [title, summary] = {
    overview: ['系统设置', '管理本机工作空间、运行配置与事件留存。'],
    accounts: ['账户与角色', '管理登录账户，调整角色和访问权限。'],
    workspace: ['工作空间配置', '设置工作空间名称、操作员名称和事件留存期。'],
    audit: ['操作审计', '查看配置变更和工作空间事件。选择记录可查看对应的链路详情。'],
  }[section]
  return (
    <div className={'page ad ad-settings-' + section}>
      <ReportHeader title={tr(title)} summary={tr(summary)}>
        {section !== 'overview' && <Link onClick={() => go('settings')}>{tr('返回设置总览')}</Link>}
      </ReportHeader>
      <div className="ad-stack">
        {(section === 'overview' || section === 'accounts') && user?.role === 'admin' && (
          <AccountManager userId={user.id} />
        )}
        {section === 'audit' && <AuditPanel state={state} go={go} dedicated />}
        {(section === 'overview' || section === 'workspace') && (
          <div className="ad-grid">
            <div className="ad-stack">
              <WorkspaceForm state={state} />
              {section === 'overview' && <AuditPanel state={state} go={go} />}
            </div>
            <aside className="ad-stack">
              <section className="panel ad-block">
                <h2>
                  <ShieldCheck size={18} />
                  {tr('本地运行环境')}
                </h2>
                <p className="ad-hint ad-pricing">
                  {tr('当前登录账户为')} {user?.name}
                  {tr('，角色为管理员。服务仅监听本机，凭证由服务端加密保存。')}
                </p>
                <div className="ad-quality">
                  <button onClick={() => go('models')}>
                    {tr('已配置模型')}
                    <strong>{state.models.length}</strong>
                  </button>
                  <button onClick={() => go('capabilities')}>
                    {tr('已注册能力')}
                    <strong>{state.capabilities.length}</strong>
                  </button>
                </div>
              </section>
              <section className="panel ad-block">
                <h2>{tr('其他配置')}</h2>
                <div className="ad-nav">
                  <button onClick={() => go('deployment')}>
                    <CloudUpload size={17} />
                    {tr('版本发布')}
                    <ChevronRight size={15} />
                  </button>
                  <button onClick={() => go('billing')}>
                    <CircleDollarSign size={17} />
                    {tr('用量与成本')}
                    <ChevronRight size={15} />
                  </button>
                  <button onClick={() => go('policies')}>
                    <ShieldCheck size={17} />
                    {tr('运行策略')}
                    <ChevronRight size={15} />
                  </button>
                </div>
              </section>
            </aside>
          </div>
        )}
      </div>
    </div>
  )
}
