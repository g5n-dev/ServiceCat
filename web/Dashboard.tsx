import { useEffect, useState, useMemo } from 'react'
import {
  Activity,
  AudioLines,
  Layers,
  ArrowUpRight,
  BadgeCheck,
  ClipboardList,
  Clock3,
  Coins,
  Inbox,
  ShieldCheck,
  Sparkles,
  SlidersHorizontal,
  Target,
  Timer,
  UserRound,
  TriangleAlert,
  ChartNoAxesCombined,
  MessagesSquare,
  ArrowUp,
  ArrowDown,
  X,
  RotateCcw,
  type LucideIcon,
} from 'lucide-react'
import {
  dashboardDraft,
  dashboardFields,
  dashboardDefaults,
  periods,
  type MetricId,
  type DashboardLayout,
  type DashboardSettings,
} from '../dashboard'
import { dashboardTurnMetrics, type DashboardTurnCard } from '../dashboardTurns'
import { callSummary, recentCalls } from '../systemApm'
import { estimate } from '../usage'
import type { Session } from '../shared'
import { intentRows } from './adminData'
import { api, ApiError, Modal, toast, type PageProps } from './ui'
import { seedVisitState, useVisitState } from './navigation'
import { useT } from './i18n'
import './dashboard.css'

type Range = DashboardLayout['range']
export const durations = { hour: '近 1 小时', day: '近 24 小时', week: '近 7 天', month: '近 30 天' }
export const ranges = { hour: 3600000, day: 86400000, week: 7 * 86400000, month: 30 * 86400000 }
const info: Record<MetricId, [string, LucideIcon, string]> = {
  active: ['活跃会话', Inbox, '时段内有活动且尚未结束的会话'],
  coverage: ['意图承接率', Target, '已承接意图数 / 有效意图数'],
  completion: ['意图完成率', BadgeCheck, '已完成意图数 / 有效意图数'],
  tasks: ['执行任务', ClipboardList, '所选会话在时段内更新过的任务'],
  waiting: ['待审批任务', Clock3, '所选任务中等待审批的数量'],
  handoff: ['人工接待占比', UserRound, '当前人工接待数 / 所选会话数'],
  missed: ['未承接意图', MessagesSquare, '含未识别、缺参和拦截的意图'],
  failures: ['执行失败', TriangleAlert, '所选任务中执行失败的数量'],
  latency: ['模型耗时 P95', Timer, '有耗时记录的模型调用第 95 百分位'],
  success: ['模型成功率', Activity, '成功 / 成功与失败的调用数'],
  tvoice: ['Tvoice P95', AudioLines, '首帧从语音分段结束算起，不含终端播放'],
  reuse: ['预取复用率', Layers, '有效预取轮次中实际复用的比例'],
  tokens: ['模型 Token 用量', Coins, '成功调用的 Token 合计，估算带 ≈'],
  budget: ['预算使用率', ChartNoAxesCombined, '工作区累计估算费用 / 当前预算'],
  releases: ['待审发布', ShieldCheck, '工作区当前等待审批的上线申请'],
}
export const metricLabel = (id: MetricId) => info[id][0]
type Props = Pick<PageProps, 'state' | 'go' | 'user'> & {
  matching: Session[]
  now: number
  range: Range
  change: (v: Range) => void
  all: boolean
  tokenLabel: (events: PageProps['state']['events']) => string
}
function values(
  { state, matching, go, now, all, tokenLabel }: Props,
  range: Range,
  voice: boolean,
  reuse: boolean,
) {
  const cutoff = now - ranges[range]
  const sessions = matching.filter((s) => s.updatedAt >= cutoff)
  const bySession = new Set(sessions.map((s) => s.id))
  const active = sessions.filter((s) => s.status !== 'ended')
  const hands = sessions.filter((s) => s.status === 'human')
  const tasks = state.tasks.filter((t) => bySession.has(t.sessionId) && t.updatedAt >= cutoff)
  const waiting = tasks.filter((t) => t.status === 'waiting_approval')
  const failed = tasks.filter((t) => t.status === 'failed')
  const rows = intentRows(matching, cutoff)
  const missed = rows.filter((r) => r.bucket === 'missed')
  const done = rows.filter((r) => r.bucket === 'completed')
  const calls = recentCalls(state.events).calls.filter(
    (c) => c.event.time >= cutoff && (all || bySession.has(c.event.sessionId)),
  )
  const { counts, successRate, duration } = callSummary(calls)
  const successes = calls.filter((c) => c.status === 'success').map((c) => c.event)
  const budget = state.settings.budget
  const cost = estimate(state.modelUsage ?? [], state.settings).total
  const pending = state.release?.requests.filter((r) => r.status === 'pending') ?? []
  const percent = (n: number, den: number) =>
    den ? ((n * 100) / den).toFixed(1).replace(/\.0$/, '') + '%' : '—'
  const apm = () => go('trace', undefined, 'system')
  const insight = () => go('insights')
  const billing = () => go('billing')
  const row = (value: number | string, note: string, open: () => void) => ({ value, note, open })
  const sample = (n: number) => 'n = ' + n
  const turns = dashboardTurnMetrics({ sessions, tasks: state.tasks, events: state.events }, cutoff, now, {
    voice,
    reuse,
  })
  const turnRow = ({ value, note, scope }: DashboardTurnCard) =>
    row(value, note, () => {
      go('quality', undefined, 'metrics')
      seedVisitState('turn.dashboard', scope)
    })
  return {
    active: row(active.length, '未结束', () => go('sessions', active[0]?.id)),
    coverage: row(
      percent(rows.length - missed.length, rows.length),
      rows.length - missed.length + ' / ' + rows.length,
      insight,
    ),
    completion: row(percent(done.length, rows.length), done.length + ' / ' + rows.length, insight),
    tasks: row(tasks.length, '时段内更新', () => go('executions')),
    waiting: row(waiting.length, '待审批', () => go('executions', waiting[0]?.id, 'approval')),
    failures: row(failed.length, '异常任务', () => go('executions', failed[0]?.id, 'issues')),
    missed: row(missed.length, sample(rows.length), insight),
    handoff: row(percent(hands.length, sessions.length), hands.length + ' / ' + sessions.length, () =>
      go('sessions', hands[0]?.id, 'human'),
    ),
    success: row(
      successRate === null ? '—' : percent(counts.success, counts.success + counts.failed),
      sample(counts.success + counts.failed),
      apm,
    ),
    latency: row(duration.n ? duration.p95 + ' ms' : '—', sample(duration.n), apm),
    tvoice: turnRow(turns.tvoice),
    reuse: turnRow(turns.reuse),
    tokens: row(successes.length ? tokenLabel(successes) : '—', sample(successes.length), billing),
    budget: row(percent(cost, budget), budget ? '工作区累计估算' : '未设置预算限制', billing),
    releases: row(pending.length, '工作区当前', () => go('policies', pending[0]?.id, 'release')),
  }
}
export function Dashboard(props: Props) {
  const tr = useT()
  const { range, change, user } = props
  const role = user?.role || ''
  const [config, set] = useState<DashboardSettings>()
  const [draft, edit] = useState<DashboardLayout>()
  const [proposal, consume] = useVisitState<{ key: string; value: string }[] | undefined>(
    'assistant.dashboard',
    undefined,
  )
  const [issue, warn] = useState('')
  const [busy, lock] = useState(false)
  const [attempt, retry] = useState(0)
  const [stale, rebase] = useState(false)
  const ready = config !== undefined
  const allowed = dashboardFields(role)
  const base = config ?? { version: 0, ...dashboardDefaults(role) }
  useEffect(() => {
    const abort = new AbortController()
    warn('')
    api<DashboardSettings>(
      '/auth/dashboard',
      undefined,
      'GET',
      AbortSignal.any([abort.signal, AbortSignal.timeout(12000)]),
    )
      .then((next) => {
        if (abort.signal.aborted) return
        set(next)
        change(next.range)
        rebase(false)
        if (proposal) {
          const plan = dashboardDraft(next, proposal, role)
          if (plan) edit(plan)
          else warn(tr('建议包含当前角色不可用的指标'))
          consume(undefined)
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) warn(e.message)
      })
    return () => abort.abort()
  }, [attempt, role])
  const shown = base.metrics.filter((k) => allowed.includes(k))
  const metrics = draft?.metrics ?? shown
  const voice = metrics.includes('tvoice')
  const reuse = metrics.includes('reuse')
  const data = useMemo(
    () => values(props, draft?.range ?? range, voice, reuse),
    [props.state, props.matching, props.now, props.all, draft?.range, range, voice, reuse],
  )
  function move(index: number, offset: number) {
    if (!draft) return
    const metrics = [...draft.metrics]
    const [item] = metrics.splice(index, 1)
    metrics.splice(index + offset, 0, item)
    edit({ ...draft, metrics })
  }
  function toggle(key: MetricId) {
    if (!draft) return
    const metrics = draft.metrics.includes(key)
      ? draft.metrics.filter((k) => k !== key)
      : [...draft.metrics, key]
    edit({ ...draft, metrics })
  }
  async function save() {
    if (!draft || busy || stale || !config || draft.metrics.length < 1 || draft.metrics.length > 6) return
    lock(true)
    warn('')
    try {
      const next = await api<DashboardSettings>(
        '/auth/dashboard',
        { ...draft, version: config.version },
        'PUT',
        AbortSignal.timeout(12000),
      )
      set(next)
      change(next.range)
      edit(undefined)
      toast(tr('个人大盘已保存'))
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) rebase(true)
      warn((e as Error).message)
    } finally {
      lock(false)
    }
  }
  function reload() {
    edit(undefined)
    set(undefined)
    retry((n) => n + 1)
  }
  const error = issue && (
    <div role="alert" className="ad-error">
      {issue}{' '}
      <button className="btn sm" disabled={busy} onClick={reload}>
        {tr('重新加载')}
      </button>
    </div>
  )
  return (
    <>
      <section className="panel dm-monitor">
        <div className="dm-head">
          <b>
            <Activity size={15} />
            {tr(role === 'admin' ? '管理员监控大盘' : '运营监控大盘')}
          </b>
          <div>
            <button
              className="btn sm"
              onClick={() => window.dispatchEvent(new Event('servicecat-dashboard-assistant'))}
            >
              <Sparkles size={14} />
              {tr('助手搭建')}
            </button>
            <button
              className="btn sm"
              disabled={!ready}
              onClick={() => {
                warn('')
                edit({ metrics: shown, range })
              }}
            >
              <SlidersHorizontal size={14} />
              {tr('自定义指标')}
            </button>
          </div>
        </div>
        {!draft && error}
        <div className="ad-stats dm-stats" data-size={shown.length}>
          {shown.map((key) => {
            const [name, Icon, meaning] = info[key]
            const { value, note, open } = data[key]
            return (
              <button data-metric={key} key={key} onClick={open} title={tr(meaning)}>
                <span>
                  <Icon size={15} />
                  {tr(name)}
                  <ArrowUpRight size={13} />
                </span>
                <strong>{value}</strong>
                <small>{tr(note)}</small>
              </button>
            )
          })}
        </div>
      </section>
      {draft && (
        <Modal
          title={tr('个人大盘预览')}
          width={650}
          onClose={() => {
            if (!busy) {
              edit(undefined)
              if (!stale) warn('')
            }
          }}
        >
          <div className="dm-editor">
            <div className="dm-head">
              <b>
                {tr('按顺序展示 1 到 6 个指标')} · {draft.metrics.length}/6
              </b>
              <select
                aria-label={tr('默认时间范围')}
                disabled={busy}
                value={draft.range}
                onChange={(e) => edit({ ...draft, range: e.target.value as Range })}
              >
                {periods.map((r) => (
                  <option key={r} value={r}>
                    {tr(durations[r])}
                  </option>
                ))}
              </select>
            </div>
            <div className="dm-choices">
              {allowed.map((k) => (
                <button
                  key={k}
                  className="btn sm"
                  aria-pressed={draft.metrics.includes(k)}
                  disabled={busy || (!draft.metrics.includes(k) && draft.metrics.length >= 6)}
                  onClick={() => toggle(k)}
                >
                  {tr(info[k][0])}
                </button>
              ))}
            </div>
            <div className="dm-list">
              {draft.metrics.map((k, i) => (
                <div key={k} data-preview={k}>
                  <div>
                    <b>{tr(info[k][0])}</b>
                    <small>{tr(info[k][2])}</small>
                  </div>
                  <strong>{data[k].value}</strong>
                  <div>
                    {([-1, 1, 0] as const).map((d) => {
                      const Icon = d === -1 ? ArrowUp : d === 1 ? ArrowDown : X
                      return (
                        <button
                          key={d}
                          className="icon-btn"
                          aria-label={
                            tr(d === -1 ? '上移' : d === 1 ? '下移' : '移除') + ' ' + tr(info[k][0])
                          }
                          disabled={busy || (d !== 0 && (i + d < 0 || i + d >= draft.metrics.length))}
                          onClick={() => (d ? move(i, d) : toggle(k))}
                        >
                          <Icon size={15} />
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))}
            </div>
            {draft.metrics.length > 6 && <div role="alert">{tr('已保留原有指标，请移除多余项后保存。')}</div>}
            <small>
              {tr('仅修改当前租户下本人的大盘。模型指标基于近期有记录的调用，预算与发布为工作区汇总。')}
            </small>
            {error}
            <div className="dm-head">
              <button className="btn sm" disabled={busy} onClick={() => edit(dashboardDefaults(role))}>
                <RotateCcw size={14} />
                {tr('恢复角色默认')}
              </button>
              <div>
                <button
                  className="btn sm"
                  disabled={busy}
                  onClick={() => {
                    edit(undefined)
                    if (!stale) warn('')
                  }}
                >
                  {tr('取消')}
                </button>
                <button
                  className="btn primary sm"
                  disabled={busy || stale || draft.metrics.length < 1 || draft.metrics.length > 6}
                  onClick={save}
                >
                  {tr('保存个人大盘')}
                </button>
              </div>
            </div>
          </div>
        </Modal>
      )}
    </>
  )
}
