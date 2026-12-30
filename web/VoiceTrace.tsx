import { useMemo, useRef, useState } from 'react'
import {
  Activity,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Download,
  List,
  SlidersHorizontal,
  TableProperties,
  Timer,
  Waypoints,
} from 'lucide-react'
import type { Session } from '../shared'
import { sessionTraces, type ApmTurn } from '../sessionApm'
import { controlLabels } from '../turnOrchestration'
import { useT } from './i18n'
import { clock, label, download } from './OperationControls'
import { channels, Empty, stamp, statuses, type PageProps } from './ui'
import { openMessage, openPlannerTrace, useVisitState } from './navigation'
import { messageText } from './turnView'
import { playbackLabel } from './turnFollowUp'
import type { useOpRoute } from './operationRoute'
import { VoiceGraph, pathStatus, voiceNodes, voiceNodeKeys, type VoiceNode } from './VoiceGraph'
import { eventNode, voicePath, voiceReport } from './voicePath'
import { pairTimings, VoiceTimings } from './VoiceTimings'
import { VoiceComparison } from './VoiceComparison'
import './voice-studio.css'
import './voice-trace.css'

type Props = Pick<PageProps, 'state' | 'go'> & {
  session?: Session
  sessions: Session[]
  route: ReturnType<typeof useOpRoute>
  invalid: boolean
  section?: string
  direction?: string
}
export default function VoiceTrace({
  session,
  sessions,
  state,
  route,
  go,
  invalid,
  section,
  direction,
}: Props) {
  const tr = useT()
  const { params, change } = route
  const groups = useMemo(
    () => (session ? sessionTraces(state, session) : []),
    [session, state.tasks, state.events],
  )
  const turnId = params.get('turn')
  const event = params.get('event')
  const step = params.get('step')
  const pinned = !!(turnId || event)
  const group = turnId
    ? groups.find((g) => g.id === turnId)
    : event
      ? groups.find((g) => g.events.some((e) => e.id === event))
      : groups[0]
  const index = group ? groups.indexOf(group) : -1
  const turn = group?.turn
  const path = group && voicePath(group, tr)
  const [snapshot] = useVisitState<{ id: string; phase: string; part?: 'lead' } | undefined>(
    'voice.path.local',
    undefined,
  )
  const local = snapshot && snapshot.id === turn?.input.id ? snapshot : undefined
  const origin = group?.events.find((e) => e.id === event)
  const focus =
    voiceNodeKeys.find((id) => id === step) ??
    (origin && eventNode(origin)) ??
    voiceNodeKeys.find((id) => path?.nodes[id].state === 'failed') ??
    voiceNodeKeys.find((id) => path?.nodes[id].state === 'warn') ??
    (turn ? 'merge' : 'input')
  const [name, Icon] = voiceNodes[focus]
  const heading = path?.nodes[focus]
  const detail = useRef<HTMLDivElement>(null)
  const [compare, toggleCompare] = useState(false)
  const filters = { tab: section, direction }
  function move(to?: ApmTurn, step?: VoiceNode, id = session?.id, replace = true) {
    change(id, { view: 'path', ...filters, turn: to?.id, step }, '', replace)
  }
  function select(node: VoiceNode) {
    move(group, node)
    const element = detail.current
    if (element && element.getBoundingClientRect().top > window.innerHeight - 160)
      element.scrollIntoView({ block: 'start' })
  }
  const option = (item: ApmTurn) =>
    (item.turn ? tr('轮次') + ' ' + item.turn.ordinal : tr('独立链路')) + ' · ' + stamp(item.at, true)
  const agent = session && state.agents.find((a) => a.id === session.agentId)
  const metrics = path?.pair ? pairTimings(path.pair) : []
  const hasMetrics = metrics.some((r) => r.ms !== undefined)
  const playback = path
    ? [
        { node: 'reflex' as const, label: '接话开始回执', ms: path.reports.lead?.startMs },
        { node: 'reflex' as const, label: '接话播完回执', ms: path.reports.lead?.endMs },
        {
          node: 'merge' as const,
          label: '两段回执间隔',
          ms: path.reports.gapMs,
          at: path.reports.lead?.endMs,
        },
        { node: 'output' as const, label: '回答开始回执', ms: path.reports.reply?.startMs },
        { node: 'output' as const, label: '回答播完回执', ms: path.reports.reply?.endMs },
      ].filter((row) => row.ms !== undefined)
    : []
  const events = path?.byNode[focus] ?? []
  const selected = turn && !turn.input.inherited
  return (
    <div className="page vt-page">
      <div className="vs-wrap">
        <header className="page-head">
          <div>
            <h1>{tr('运行链路图')}</h1>
            <p>{tr('按轮查看实际执行、跳过原因和耗时。点选节点查看当时的记录。')}</p>
          </div>
          <div className="vs-actions">
            <button
              className="btn"
              onClick={() =>
                change(session?.id, { ...filters, event: origin?.id || group?.events.at(-1)?.id }, '')
              }
            >
              <List size={15} />
              {tr('事件列表')}
            </button>
            {session && (
              <button
                className="btn"
                onClick={() =>
                  change(session.id, { ...filters, view: 'apm', turn: group?.id, node: origin?.id }, '')
                }
              >
                <Activity size={15} />
                {tr('会话 APM')}
              </button>
            )}
            <button
              className="btn"
              onClick={() => go('agents', agent?.id, 'orchestration')}
              disabled={!!session && !agent}
            >
              <SlidersHorizontal size={15} />
              {tr('语音编排')}
            </button>
          </div>
        </header>
        <div className="vs-toolbar vt-toolbar">
          <select
            aria-label={tr('选择会话')}
            value={session?.id ?? ''}
            onChange={(e) => move(undefined, undefined, e.target.value, false)}
          >
            {!session && (
              <option value="" disabled>
                {tr('选择会话')}
              </option>
            )}
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {tr(channels[s.channel])} · {s.name} · {s.id}
              </option>
            ))}
          </select>
          {!!groups.length && (
            <div className="vs-nav">
              <button
                className="icon-btn"
                aria-label={tr('上一轮')}
                disabled={index < 0 || index >= groups.length - 1}
                onClick={() => move(groups[index + 1], focus)}
              >
                <ChevronLeft size={17} />
              </button>
              <select
                aria-label={tr('选择轮次')}
                value={group?.id ?? ''}
                onChange={(e) =>
                  move(
                    groups.find((g) => g.id === e.target.value),
                    focus,
                  )
                }
              >
                {!group && (
                  <option value="" disabled>
                    {tr('选择轮次')}
                  </option>
                )}
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {option(g)}
                  </option>
                ))}
              </select>
              <button
                className="icon-btn"
                aria-label={tr('下一轮')}
                disabled={index <= 0}
                onClick={() => move(groups[index - 1], focus)}
              >
                <ChevronRight size={17} />
              </button>
              <button className="btn sm" aria-pressed={!pinned} disabled={!pinned} onClick={() => move()}>
                {tr('跟随最新')}
              </button>
            </div>
          )}
          {groups.length > 1 && (
            <button className="btn sm" aria-pressed={compare} onClick={() => toggleCompare(!compare)}>
              <TableProperties size={14} />
              {tr('轮次对比')}
            </button>
          )}
          {path && (
            <button
              className="vs-link vt-export"
              onClick={() => download(voiceReport(path), 'servicecat-voice-path')}
              title={tr('只含节点状态、计时和汇合策略，不含对话内容和标识。')}
            >
              <Download size={14} />
              {tr('导出诊断摘要')}
            </button>
          )}
        </div>
        {compare && groups.length > 1 && (
          <VoiceComparison
            key={group?.id ?? session?.id}
            groups={groups}
            index={index}
            pick={(item, node) => {
              move(item, node)
              toggleCompare(false)
            }}
          />
        )}
        {group && path && heading && session ? (
          <>
            <div className="vt-sentence">
              <Waypoints size={16} />
              {path.decision && <b>{tr(controlLabels[path.decision.kind])}</b>}
              <span className="ellipsis" title={turn && messageText(turn.input)}>
                {turn ? messageText(turn.input) : tr('独立链路，未关联用户消息')}
              </span>
              {turn?.input.caseInfo?.planning && (
                <button
                  className="vs-link"
                  onClick={() =>
                    openPlannerTrace(session.id, turn.input.id, turn.input.caseInfo!.planning!.profile.id)
                  }
                >
                  {tr('规划执行链路')}
                  <ArrowUpRight size={13} />
                </button>
              )}
              {turn && (
                <button className="vs-link" onClick={() => openMessage(session.id, turn.input.id)}>
                  {tr('查看会话')}
                  <ArrowUpRight size={13} />
                </button>
              )}
              {selected && (
                <button className="vs-link" onClick={() => go('quality', turn.input.id, 'metrics')}>
                  {tr('轮次详情')}
                  <ArrowUpRight size={13} />
                </button>
              )}
            </div>
            {local && (
              <div className="vs-indicator">
                {tr('跳转时的本机播报')} · {local.part === 'lead' && tr('接话短句') + ' · '}
                {tr(local.phase)} · {tr('仅在本页显示，不计入访客回执和导出摘要。')}
              </div>
            )}
            <VoiceGraph
              nodes={path.nodes}
              label="本轮执行路径"
              selected={focus}
              onSelect={select}
              direct={path.direct}
            />
            <div className="vs-bottom" ref={detail}>
              <section className="panel vs-box vt-detail" data-selected={focus}>
                <header>
                  <Icon size={17} />
                  <h2>{tr(name)}</h2>
                  <small>{tr(pathStatus(heading.state))}</small>
                </header>
                <div className="vt-outcome">
                  <strong>{heading.text}</strong>
                  {heading.note && <span>{heading.note}</span>}
                </div>
                {!!path.facts[focus].length && (
                  <dl>
                    {path.facts[focus].map(([label, value], i) => (
                      <div key={i}>
                        <dt>{label}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
                {focus === 'business' &&
                  turn?.jobs.map((job) => (
                    <button className="vs-link" key={job.id} onClick={() => go('executions', job.id)}>
                      {job.capabilityId} · {tr(statuses[job.status] || job.status)}
                      <ArrowUpRight size={14} />
                    </button>
                  ))}
                {heading.state === 'missing' && <p>{tr('当前轮次缺少可验证的记录，未使用现行配置补全。')}</p>}
                {focus === 'output' && (
                  <p>{tr('合成、首帧下发或接话片段回执均不能证明整轮播完。手动重听另见事件列表。')}</p>
                )}
                <div className="vt-events" key={group.id + focus}>
                  {events.map((e) => (
                    <button key={e.id} onClick={() => change(session.id, { ...filters, event: e.id }, '')}>
                      <time>{clock(e.time)}</time>
                      <span>
                        {label(e, tr)}
                        {e.data.part === 'lead' ? ' · ' + tr('接话短句') : ''}
                        {e.type === 'voice.playback' ? ' · ' + tr(playbackLabel(e.data.phase)) : ''}
                      </span>
                      <ArrowUpRight size={13} />
                    </button>
                  ))}
                  {!events.length && <p>{tr('本节点暂无可跳转的原始事件。')}</p>}
                </div>
              </section>
              <section className="panel vs-box vt-timing">
                <header>
                  <Timer size={17} />
                  <h2>{tr('执行耗时')}</h2>
                  <small>{tr('实际记录')}</small>
                </header>
                {path.pair && (
                  <>
                    <b>{path.mergeSummary}</b>
                    {hasMetrics && (
                      <>
                        <VoiceTimings rows={metrics} />
                        <p>{tr('双路从同一请求起点计时，包含等待时间。各条横线不可相加。')}</p>
                      </>
                    )}
                  </>
                )}
                {path.decision && (
                  <p className="vs-callout">
                    {tr(path.decision.source)} · {tr(path.decision.reason)}
                  </p>
                )}
                {!!playback.length && (
                  <>
                    <b>{tr('浏览器播放回执')}</b>
                    <VoiceTimings rows={playback} />
                    <p>{tr('从接收用户输入到服务端收到播放回执，包含网络传输时间。')}</p>
                    {path.reports.gapMs !== undefined && (
                      <p>{tr('蓝色区间从接话播完到回答开始，按服务端收到回执的时间计算。')}</p>
                    )}
                  </>
                )}
                {!!path.timings.length && (
                  <>
                    {path.pair && <b>{tr('其他耗时记录')}</b>}
                    <VoiceTimings rows={path.timings} />
                    <p>{tr('各阶段独立计时，缺少记录的阶段已省略。')}</p>
                  </>
                )}
                {!hasMetrics && !path.timings.length && !playback.length && <p>{tr('本轮暂无耗时记录')}</p>}
              </section>
            </div>
          </>
        ) : (
          <Empty>
            {tr(
              invalid
                ? '所选会话不存在或已不可见'
                : pinned
                  ? '所选轮次或事件已不可用，请重新选择。'
                  : '没有可展示的轮次，请先开始一次对话。',
            )}
            {pinned && (
              <button className="btn sm" onClick={() => move()}>
                {tr('跟随最新')}
              </button>
            )}
            {!session && !invalid && (
              <button className="btn sm" onClick={() => go('voice')}>
                {tr('实时语音')}
              </button>
            )}
          </Empty>
        )}
      </div>
    </div>
  )
}
