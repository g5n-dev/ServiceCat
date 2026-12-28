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
import { bucketFor, tokenLabel } from './adminData'
import { ranges, durations, type Range } from './overviewData'
import { useLiveSignal } from './useLiveMotion'
import { api, ApiError, Modal, stamp, toast, type PageProps } from './ui'
import { seedVisitState, useVisitState } from './navigation'
import { useT } from './i18n'
import './dashboard.css'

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
  openInsights: () => void
  onDefault: (v: Range) => void
}
function values(
  { state, matching, go, now, all, openInsights }: Props,
  range: Range,
  voice: boolean,
  reuse: boolean,
  modelCalls: ReturnType<typeof recentCalls>['calls'],
  cost: number,
) {
  const cutoff = now - ranges[range]
  const sessions = matching.filter((s) => s.updatedAt >= cutoff)
  const bySession = new Set(sessions.map((s) => s.id))
  const active = sessions.filter((s) => s.status !== 'ended')
  const hands = sessions.filter((s) => s.status === 'human')
  const tasks = state.tasks.filter((t) => bySession.has(t.sessionId) && t.updatedAt >= cutoff)
  const waiting = tasks.filter((t) => t.status === 'waiting_approval')
  const failed = tasks.filter((t) => t.status === 'failed')
  let valid = 0,
    missed = 0,
    done = 0
  for (const session of matching) {
    for (const intent of session.intents) {
      if (intent.createdAt < cutoff) continue
      const bucket = bucketFor(intent)
      if (!bucket) continue
      valid++
      if (bucket === 'missed') missed++
      if (bucket === 'completed') done++
    }
  }
  const calls = modelCalls.filter((c) => c.event.time >= cutoff && (all || bySession.has(c.event.sessionId)))
  const { counts, successRate, duration } = callSummary(calls)
  const successes = calls.filter((c) => c.status === 'success').map((c) => c.event)
  const budget = state.settings.budget
  const pending = state.release?.requests.filter((r) => r.status === 'pending') ?? []
  const percent = (n: number, den: number) =>
    den ? ((n * 100) / den).toFixed(1).replace(/\.0$/, '') + '%' : '—'
  const apm = () => go('trace', undefined, 'system')
  const billing = () => go('billing')
  const row = (value: number | string, note: string, open: () => void, fraction?: number) => ({
    value,
    note,
    open,
    fraction,
  })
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
      percent(valid - missed, valid),
      valid - missed + ' / ' + valid,
      openInsights,
      valid ? (valid - missed) / valid : undefined,
    ),
    completion: row(
      percent(done, valid),
      done + ' / ' + valid,
      openInsights,
      valid ? done / valid : undefined,
    ),
    tasks: row(tasks.length, '时段内更新', () => go('executions')),
    waiting: row(waiting.length, '待审批', () => go('executions', waiting[0]?.id, 'approval')),
    failures: row(failed.length, '异常任务', () => go('executions', failed[0]?.id, 'issues')),
    missed: row(missed, sample(valid), openInsights),
    handoff: row(
      percent(hands.length, sessions.length),
      hands.length + ' / ' + sessions.length,
      () => go('sessions', hands[0]?.id, 'human'),
      sessions.length ? hands.length / sessions.length : undefined,
    ),
    success: row(
      successRate === null ? '—' : percent(counts.success, counts.success + counts.failed),
      sample(counts.success + counts.failed),
      apm,
      successRate ?? undefined,
    ),
    latency: row(duration.n ? duration.p95 + ' ms' : '—', sample(duration.n), apm),
    tvoice: turnRow(turns.tvoice),
    reuse: turnRow(turns.reuse),
    tokens: row(successes.length ? tokenLabel(successes) : '—', sample(successes.length), billing),
    budget: row(
      percent(cost, budget),
      budget ? '工作区累计估算' : '未设置预算限制',
      billing,
      budget ? cost / budget : undefined,
    ),
    releases: row(pending.length, '工作区当前', () => go('policies', pending[0]?.id, 'release')),
  }
}
function MetricValue({ value, fraction }: { value: string | number; fraction?: number }) {
  const ref = useLiveSignal<HTMLElement>('dashboard', value)
  return (
    <strong ref={ref}>
      {value}
      {fraction !== undefined && (
        <svg className="dm-gauge" viewBox="0 0 32 32" aria-hidden="true">
          <circle cx="16" cy="16" r="13" opacity=".22" />
          <circle
            cx="16"
            cy="16"
            r="13"
            pathLength="100"
            strokeDasharray="100"
            strokeDashoffset={100 - Math.max(0, Math.min(1, fraction)) * 100}
          />
        </svg>
      )}
    </strong>
  )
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
        if (attempt) change(next.range)
        else props.onDefault(next.range)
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
  const model = metrics.some((k) => k === 'success' || k === 'tokens' || k === 'latency')
  const budget = metrics.includes('budget')
  const { events, modelUsage, settings } = props.state
  const calls = useMemo(() => (model ? recentCalls(events).calls : []), [model, events])
  const cost = useMemo(
    () => (budget ? estimate(modelUsage ?? [], settings).total : 0),
    [budget, modelUsage, settings],
  )
  const data = useMemo(
    () => values(props, draft?.range ?? range, voice, reuse, calls, cost),
    [props.state, props.matching, props.now, props.all, draft?.range, range, voice, reuse, calls, cost],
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
            <time className="dm-time" dateTime={new Date(props.now).toISOString()}>
              {stamp(props.now, true)}
            </time>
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
            const { value, note, open, fraction } = data[key]
            return (
              <button data-metric={key} key={key} onClick={open} title={tr(meaning)}>
                <span>
                  <Icon size={15} />
                  {tr(name)}
                  <ArrowUpRight size={13} />
                </span>
                <MetricValue value={value} fraction={fraction} />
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
              {role === 'admin' && (
                <button
                  className="btn sm"
                  disabled={busy}
                  onClick={() =>
                    edit({
                      ...draft,
                      metrics: ['active', 'success', 'latency', 'tokens', 'budget', 'releases'],
                    })
                  }
                >
                  {tr('模型监控布局')}
                </button>
              )}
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
