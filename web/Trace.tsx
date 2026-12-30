import { ToolResult } from './ToolResult'
import { sessionTraces } from '../sessionApm'
import { phoneSummary } from './phoneView'
import { openMessage, latestSession, useVisibleSession } from './navigation'
import { useT } from './i18n'
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, ArrowUpRight, Download, History, ListFilter, Waypoints, X } from 'lucide-react'
import type { EventRecord, Session } from '../shared'
import { Empty, format, Json, type PageProps } from './ui'
import {
  SearchBox,
  Tabs,
  CopyKey,
  clock,
  includes,
  download,
  DetailHeading,
  OpenSession,
  CopyDetail,
  revealRow,
  label,
  tone,
} from './OperationControls'
import { useOpRoute } from './operationRoute'
const Replay = lazy(() => import('./Replay'))
const VoiceTrace = lazy(() => import('./VoiceTrace'))
const SessionApm = lazy(() => import('./SessionApm').then((x) => ({ default: x.SessionApm })))

function duration(ms: number) {
  if (ms < 1000) return ms + ' ms'
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' s'
  return Math.floor(ms / 60000) + ' min ' + Math.floor((ms / 1000) % 60) + ' s'
}
function useTraceScope(props: PageProps) {
  const { state, go, sub } = props
  const route = useOpRoute(props)
  const { id, params } = route
  const task = id ? state.tasks.find((t) => t.id === id) : undefined
  const direct = id && !task ? state.events.find((e) => e.id === id || e.traceId === id) : undefined
  const active = params.get('event') || (direct?.id === id ? id : '') || ''
  const taskId = task?.id
  const round = params.get('round') || (direct?.traceId === id ? id : '') || ''
  const voice = sub === 'voice'
  const section = voice ? 'voice' : undefined
  const requested = params.get('direction')
  const direction = voice && (requested === 'inbound' || requested === 'outbound') ? requested : undefined
  const sessions = useMemo(
    () =>
      direction
        ? state.sessions.filter((s) => s.phone?.direction === direction)
        : voice
          ? state.sessions.filter((s) => ['voice', 'phone', 'avatar', 'sim'].includes(s.channel))
          : state.sessions,
    [state.sessions, voice, direction],
  )
  const target = task?.sessionId || (direct ? direct.sessionId || 'workspace' : id)
  const session = target ? sessions.find((s) => s.id === target) : latestSession(sessions, state.events)
  useVisibleSession(props.visibleSession, session?.id)
  const chosen =
    target === 'workspace' && !voice ? 'workspace' : session?.id || (!target && !voice ? 'workspace' : '')
  const invalid = !!target && !chosen
  return {
    state,
    go,
    voice,
    section,
    direction,
    chosen,
    invalid,
    session: chosen === 'workspace' ? undefined : session,
    sessions,
    taskId,
    active,
    round,
    route,
  }
}

// Resolve legacy task, session and event links before choosing a view. The
// APM view never builds the event timeline or reads its replay snapshot.
export default function Trace(props: PageProps) {
  const scope = useTraceScope(props)
  const { session, state, go, route, sessions, voice } = scope
  if (route.params.get('view') === 'path') return <VoiceTrace key={session?.id} {...scope} />
  if (session && route.params.get('view') === 'apm') {
    return (
      <SessionApm
        key={session.id}
        session={session}
        state={state}
        go={go}
        params={route.params}
        sessions={sessions}
        voice={voice}
      />
    )
  }
  return <EventTimeline {...scope} />
}

function EventTimeline({
  state,
  go,
  voice,
  section,
  direction,
  chosen,
  invalid,
  session,
  sessions,
  taskId,
  active,
  round,
  route,
}: ReturnType<typeof useTraceScope>) {
  const { id, params, q, change } = route
  const tr = useT()
  const [replay, open] = useState<{ session: Session; events: EventRecord[]; focus?: string }>()
  const [limit, more] = useState(150)
  const { timeline, rounds } = useMemo(() => {
    const first = new Map<string, number>()
    const timeline = state.events
      .filter((e) => (e.sessionId || 'workspace') === chosen)
      .map((e) => {
        if (!first.has(e.traceId)) first.set(e.traceId, e.time)
        return { event: e, delta: e.time - first.get(e.traceId)! }
      })
    return { timeline, rounds: [...first.keys()].reverse() }
  }, [state.events, chosen])
  // Keep playback pinned until the viewer chooses to jump to a new receipt.
  const latestReceipt =
    replay && session?.id === replay.session.id ? session.messages.findLast((m) => m.outcome) : undefined
  const refreshPlayback =
    latestReceipt && session && !replay?.session.messages.some((m) => m.id === latestReceipt.id)
      ? () => open({ session, events: timeline.map((t) => t.event), focus: latestReceipt.id })
      : undefined
  const tabs = [
    { key: 'all', name: tr('全部事件') },
    { key: 'intent', name: tr('意图') },
    { key: 'model', name: tr('模型') },
    { key: 'execution', name: tr('执行') },
    { key: 'errors', name: tr('异常') },
  ]
  const tab = tabs.find((t) => t.key === params.get('stage'))?.key || (taskId ? 'execution' : 'all')
  const filters = { tab: section, direction, stage: tab, round }
  function filterCalls(value: string) {
    // Keep a selected call pinned when widening the filter. Otherwise pick a
    // matching call once, so subsequent traffic cannot move the reader.
    const matching = value ? state.sessions.filter((s) => s.phone?.direction === value) : []
    const chosenCall =
      session && (!value || session.phone?.direction === value)
        ? session
        : latestSession(matching, state.events)
    change(chosenCall?.id, { tab: section, direction: value }, '')
  }
  function update(add: Partial<typeof filters> & { event?: string }, text = q, replace = false) {
    change(taskId || chosen, { ...filters, ...add }, text, replace)
  }
  function reset() {
    change(invalid ? undefined : chosen, { tab: section }, '', true)
  }
  const base = timeline.filter(
    ({ event: e }) =>
      (!taskId || e.taskId === taskId) &&
      (!round || e.traceId === round) &&
      (!q ||
        includes(
          [
            e.type,
            label(e, tr),
            e.id,
            e.sessionId,
            e.traceId,
            e.taskId,
            e.intentId,
            JSON.stringify(e.data),
          ].join(' '),
          q,
        )),
  )
  const counts = new Map<string, number>()
  const rows = base.filter(({ event }) => {
    const dot = event.type.indexOf('.')
    const stage = dot < 0 ? '' : event.type.slice(0, dot)
    const error = tone(event) === 'op-bad'
    if (stage === 'intent' || stage === 'model' || stage === 'execution')
      counts.set(stage, (counts.get(stage) ?? 0) + 1)
    if (error) counts.set('errors', (counts.get('errors') ?? 0) + 1)
    return tab === 'all' || (tab === 'errors' ? error : stage === tab)
  })
  counts.set('all', base.length)
  const selected = active ? rows.find((r) => r.event.id === active) : rows.at(-1)
  const e = selected?.event
  const detail = new URLSearchParams()
  if (voice) detail.set('tab', 'voice')
  if (direction) detail.set('direction', direction)
  if (e) detail.set('event', e.id)
  // Ringing and an agent's opening are independent of customer turns.
  const phoneTraces = useMemo(
    () => (session?.phone ? sessionTraces(state, session) : undefined),
    [session, state.events, state.tasks],
  )
  const phoneTurn = e && phoneTraces?.find((group) => group.events.some((item) => item.id === e.id))?.turn
  const visibleCount = Math.max(limit, active && selected ? rows.length - rows.indexOf(selected) : 0)
  const visible = rows.slice(-visibleCount)
  const viewport = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useEffect(() => {
    more(150)
    follow.current = true
    open(undefined)
  }, [id, voice])
  useEffect(() => {
    if (active) revealRow(viewport.current)
    else if (viewport.current && follow.current) viewport.current.scrollTop = viewport.current.scrollHeight
  }, [chosen, active, visible.at(-1)?.event.id])
  function linked(page: 'executions' | 'sessions' | 'voice', key?: string) {
    if (e && !active) update({ event: e.id }, q, true)
    if (page === 'sessions' && session && e) {
      const turn = phoneTraces
        ? phoneTurn
        : sessionTraces(state, session).find((g) => g.events.some((ev) => ev.id === e.id))?.turn
      if (turn) return openMessage(session.id, turn.input.id)
    }
    go(page, key)
  }
  return (
    <div className="page op-page">
      <div className="page-head">
        <div>
          <h1>{voice ? tr('语音链路追踪') : tr('链路追踪')}</h1>
          <p>
            {voice
              ? tr('查看终端通话、实时语音、电话仿真和数字人的交互事件。')
              : tr('按事件时间查看意图修订、策略命中、模型调用与执行结果。')}
          </p>
        </div>
        <div className="op-actions">
          {session && (
            <button
              className="btn"
              onClick={() =>
                change(
                  chosen,
                  {
                    view: 'path',
                    tab: section,
                    direction,
                    event: active || (taskId || round ? e?.id : undefined),
                  },
                  '',
                )
              }
            >
              <Waypoints size={15} />
              {tr('运行链路图')}
            </button>
          )}
          {session && (
            <button
              className="btn"
              onClick={() =>
                change(chosen, { view: 'apm', tab: section, direction, node: active || undefined }, '')
              }
            >
              <Activity size={15} />
              {tr('会话 APM')}
            </button>
          )}
          <button
            className="btn"
            disabled={!rows.length}
            onClick={() =>
              download(
                rows.map((r) => r.event),
                'servicecat-' + chosen,
              )
            }
          >
            <Download size={15} />
            {tr('导出事件')}
          </button>
          <button
            className="btn primary"
            disabled={!session || (!timeline.length && !session?.messages.length)}
            onClick={() => {
              // A live trace can switch to another customer while playback is open.
              if (session) open({ session, events: timeline.map((t) => t.event) })
            }}
          >
            <History size={16} />
            {tr('会话回放')}
          </button>
        </div>
      </div>
      <div className="op-split">
        <section className="panel op-main">
          <div className={'op-tools' + (voice ? ' op-call-tools' : '')}>
            <select
              aria-label={tr('选择会话')}
              value={chosen}
              onChange={(e) => change(e.target.value, { tab: section, direction }, '')}
            >
              {invalid && (
                <option value="" disabled>
                  {tr('会话或链路已失效')}
                </option>
              )}
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.phone && phoneSummary(s, tr) + ' · '}
                  {s.name} · {s.id}
                  {s.demo ? tr('（示例）') : ''}
                </option>
              ))}
              {!voice && <option value="workspace">{tr('工作空间操作记录')}</option>}
              {voice && !sessions.length && !invalid && <option value="">{tr('暂无语音会话')}</option>}
            </select>
            {voice && (
              <select
                aria-label={tr('筛选通话方向')}
                value={direction ?? ''}
                onChange={(e) => filterCalls(e.target.value)}
              >
                <option value="">{tr('全部通话')}</option>
                <option value="inbound">{tr('电话呼入')}</option>
                <option value="outbound">{tr('电话呼出')}</option>
              </select>
            )}
            <SearchBox value={q} set={(text) => update({}, text, true)} placeholder={tr('事件、参数或 ID')} />
          </div>
          <div className="op-filters">
            <Tabs
              selected={tab}
              tabs={tabs.map((t) => ({ ...t, count: counts.get(t.key) ?? 0 }))}
              onChange={(value) => update({ stage: value })}
            />
            {taskId ? (
              <button
                className="tag op-filter"
                aria-label={tr('移除任务筛选')}
                onClick={() => change(chosen, { ...filters, stage: 'all' })}
              >
                {taskId.slice(0, 8)}
                <X size={13} />
              </button>
            ) : (
              rounds.length > 1 && (
                <select
                  aria-label={tr('筛选链路 ID')}
                  value={round}
                  onChange={(e) => update({ round: e.target.value })}
                >
                  <option value="">{tr('全部链路')}</option>
                  {rounds.map((key) => (
                    <option value={key} key={key}>
                      {key.slice(0, 12)}
                    </option>
                  ))}
                </select>
              )
            )}
          </div>
          <div
            className="op-rows"
            ref={viewport}
            onScroll={(ev) => {
              const el = ev.currentTarget
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20
            }}
          >
            <div className="op-grid op-event op-labels">
              <span>{tr('事件时间')}</span>
              <span>{tr('事件名称')}</span>
              <span>{tr('阶段')}</span>
              <span>{tr('链路偏移')}</span>
            </div>
            {rows.length > visibleCount && (
              <button className="op-more" onClick={() => more(visibleCount + 150)}>
                {tr('加载更早事件 · 还有')} {rows.length - visibleCount} {tr('条')}
              </button>
            )}
            {visible.map(({ event: r, delta }) => (
              <button
                key={r.id}
                aria-pressed={r === e}
                className={'op-grid op-event op-selectable ' + tone(r)}
                onClick={() => {
                  update({ event: r.id })
                  if (matchMedia('(max-width: 880px)').matches)
                    requestAnimationFrame(() =>
                      document.querySelector('.op-detail')?.scrollIntoView({ block: 'start' }),
                    )
                }}
              >
                <time>{clock(r.time)}</time>
                <span className="op-marker">
                  <i />
                  <code className="ellipsis">{r.type}</code>
                </span>
                <span className="ellipsis">{label(r, tr) !== r.type ? label(r, tr) : tr('工作空间')}</span>
                <time>+{duration(delta)}</time>
              </button>
            ))}
            {!rows.length && (
              <div className="op-recover">
                <p>
                  {invalid
                    ? tr('未找到指定的会话或链路')
                    : timeline.length
                      ? tr('没有匹配的事件')
                      : tr('暂无事件记录')}
                </p>
                {(id || q || round || direction || tab !== 'all') && (
                  <button className="btn sm" onClick={reset}>
                    {invalid ? tr('返回链路列表') : tr('清除筛选')}
                  </button>
                )}
              </div>
            )}
          </div>
        </section>
        <aside className="panel op-detail">
          {e ? (
            <>
              <div className="between">
                <h2>{label(e, tr) === e.type ? tr('事件详情') : label(e, tr)}</h2>
                <span className="muted">v{e.version}</span>
              </div>
              <div className="op-id">
                <CopyKey value={e.type} />
                <CopyDetail path={'trace/' + chosen + '?' + detail} />
              </div>
              <dl className="op-facts">
                <dt>{tr('时间')}</dt>
                <dd>
                  {format(e.time)}.{String(e.time % 1000).padStart(3, '0')}
                </dd>
                <dt>{tr('链路偏移')}</dt>
                <dd>+{duration(selected.delta)}</dd>
                {typeof e.data.durationMs === 'number' && (
                  <>
                    <dt>{tr('耗时')}</dt>
                    <dd>{duration(e.data.durationMs)}</dd>
                  </>
                )}
                {session && (
                  <>
                    <dt>{tr('会话')}</dt>
                    <dd>
                      <OpenSession session={session} open={() => linked('sessions', session.id)} />
                    </dd>
                  </>
                )}
                {session && session.phone && (
                  <>
                    <dt>{tr('通话状态')}</dt>
                    <dd>{phoneSummary(session, tr)}</dd>
                    {session.phone.purpose && (
                      <>
                        <dt>{tr('呼出目的')}</dt>
                        <dd>{session.phone.purpose}</dd>
                      </>
                    )}
                    {session.phone.connectedAt !== undefined && session.phone.endedAt !== undefined && (
                      <>
                        <dt>{tr('通话时长')}</dt>
                        <dd>{duration(Math.max(0, session.phone.endedAt - session.phone.connectedAt))}</dd>
                      </>
                    )}
                  </>
                )}
                {e.agentId && (
                  <>
                    <dt>{tr('智能体')}</dt>
                    <dd>{state.agents.find((a) => a.id === e.agentId)?.name || e.agentId}</dd>
                  </>
                )}
                <dt>Trace ID</dt>
                <dd>
                  <CopyKey value={e.traceId} />
                </dd>
                <dt>{tr('事件 ID')}</dt>
                <dd>
                  <CopyKey value={e.id} />
                </dd>
                {e.intentId && (
                  <>
                    <dt>{tr('意图 ID')}</dt>
                    <dd>
                      <CopyKey value={e.intentId} />
                    </dd>
                  </>
                )}
                {e.taskId && (
                  <>
                    <dt>{tr('任务 ID')}</dt>
                    <dd>
                      <CopyKey value={e.taskId} />
                    </dd>
                  </>
                )}
              </dl>
              <DetailHeading
                link={
                  e.taskId && (
                    <button className="op-link" onClick={() => linked('executions', e.taskId)}>
                      {tr('查看任务')}
                      <ArrowUpRight size={13} />
                    </button>
                  )
                }
              >
                {tr('事件数据')}
              </DetailHeading>
              <Json value={e.data} />
              {e.data.resultDeferred === true && e.taskId && <ToolResult id={e.taskId} />}
              <div className="op-actions">
                {session && session.phone && session.status === 'active' && (
                  <button className="btn sm" onClick={() => linked('voice', session.id)}>
                    {tr('继续电话仿真')} <ArrowUpRight size={13} />
                  </button>
                )}
                {e.sessionId && (!session?.phone || phoneTurn) && (
                  <button
                    className="btn sm"
                    onClick={() => go('quality', phoneTurn?.input.id || e.traceId, 'metrics')}
                  >
                    {tr('查看轮次')}
                  </button>
                )}
                {e.sessionId && (
                  <button className="btn sm" onClick={() => go('quality', 'e:' + e.id, 'cases')}>
                    {tr('收录 Badcase')}
                  </button>
                )}
                {e.taskId && (
                  <button
                    className="btn sm"
                    onClick={() =>
                      change(
                        taskId ? chosen : e.taskId,
                        { tab: section, direction, stage: 'all', event: e.id },
                        '',
                      )
                    }
                  >
                    <ListFilter size={14} />
                    {taskId ? tr('清除任务筛选') : tr('仅看此任务')}
                  </button>
                )}
                <button
                  className="btn sm"
                  onClick={() =>
                    change(
                      chosen,
                      { tab: section, direction, stage: 'all', round: round ? '' : e.traceId, event: e.id },
                      '',
                    )
                  }
                >
                  <Activity size={14} />
                  {round ? tr('清除链路筛选') : tr('仅看此链路')}
                </button>
              </div>
            </>
          ) : active ? (
            <div className="op-recover" role="status">
              <p>{tr('事件已过期或不在当前筛选中')}</p>
              <button className="btn sm" onClick={reset}>
                {tr('查看可用事件')}
              </button>
            </div>
          ) : (
            <Empty>{tr('选择事件查看数据')}</Empty>
          )}
        </aside>
      </div>
      {replay && (
        <Suspense fallback={null}>
          <Replay key={replay.focus} refresh={refreshPlayback} {...replay} close={() => open(undefined)} />
        </Suspense>
      )}
    </div>
  )
}
