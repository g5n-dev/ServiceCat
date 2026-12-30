import { useMemo } from 'react'
import { ArrowUpRight, AudioLines, ChevronLeft, ChevronRight, ShieldCheck, Waypoints } from 'lucide-react'
import type { Session, State } from '../shared'
import { buildTurns, manualSynthesis, type Turn } from '../turns'
import { orchestration, controlLabels } from '../turnOrchestration'
import { EffectSwitch, useDisplaySwitch } from './IntentMeteors'
import { useT } from './i18n'
import { openMessage, openVoicePath, seedVisitState, useVisitState } from './navigation'
import { threadKey } from './sessionMemory'
import { intentName, messageText, ordered } from './turnView'
import { primaryTask, browserReceipts } from './turnFollowUp'
import { statuses, statusColor, type PageProps } from './ui'
import type { PlaybackEvent, PlaybackPhase } from './voicePlayback'
import './session-signals.css'

const owner = { native: '实时模型回复', workspace: '工作区对话', operator: '人工坐席' }
const risk = { low: '低风险', medium: '中风险', high: '高风险' }
const phase: Record<PlaybackPhase, string> = {
  playing: '正在播放',
  ended: '播放完成',
  interrupted: '播放已打断',
  synthesizing: '正在合成',
  paused: '播放暂停',
  failed: '播放失败',
}
const ms = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) + ' ms' : undefined

type Item = { text: string; value?: string; color?: string; literal?: boolean }
function Flow({ steps }: { steps: Item[] }) {
  const tr = useT()
  return (
    <ol className="board-flow">
      {steps.map(({ text, value, color, literal }, i) => (
        <li key={i}>
          {i > 0 && <ChevronRight size={13} aria-hidden />}
          <span data-color={color}>
            {literal ? text : tr(text)}
            {value && <b>{value}</b>}
          </span>
        </li>
      ))}
    </ol>
  )
}

function voiceSteps(turn: Turn, local?: PlaybackEvent) {
  const { input, events } = turn
  const route = input.caseInfo?.voiceRouting
  const linked = events.filter((e) => e.data.turnId === input.id && !manualSynthesis(e))
  const steps: Item[] = []
  const asr = events.find(
    (e) =>
      (e.type === 'asr.completed' || e.type === 'asr.restored') &&
      (e.data.turnId === input.id ||
        (e.data.turnId === undefined &&
          e.data.speechId === input.clientMessageId &&
          !!input.clientMessageId)),
  )
  if (route?.input || asr || input.caseInfo?.recognition)
    steps.push({
      text:
        route?.input === 'realtime' || (!route?.input && asr?.data.realtime === true)
          ? '实时模型转写'
          : route?.input === 'asr'
            ? '工作区 ASR'
            : '转写完成',
      value: ms(asr?.data.latencyMs),
    })
  if (linked.some((e) => e.type === 'asr.failed')) steps.push({ text: '转写失败', color: 'red' })
  if (input.caseInfo?.backchannel || input.caseInfo?.playbackPause) steps.push({ text: '不新增播报' })
  else if (route?.output && Object.hasOwn(owner, route.output)) {
    steps.push({ text: owner[route.output], value: ms(route.durationMs) })
    if (route.playback === 'none') steps.push({ text: '仅显示文字' })
  }
  const tts = linked.find((e) => e.type === 'tts.completed')
  if (tts) steps.push({ text: '已合成', value: ms(tts.data.latencyMs) })
  if (linked.some((e) => e.type === 'tts.failed' || (e.type === 'voice.failed' && !e.data.reason)))
    steps.push({ text: '语音链路失败', color: 'red' })
  const first = ms(
    input.caseInfo?.simDownlinkMs ?? linked.find((e) => e.type === 'sim.downlink')?.data.latencyMs,
  )
  if (first) steps.push({ text: '云端下发首帧', value: first })
  if (linked.some((e) => e.type === 'sim.delivery')) steps.push({ text: '收到片段播放回执' })
  if (linked.some((e) => e.type === 'sim.interrupted'))
    steps.push({ text: '终端播放被打断', color: 'orange' })
  for (const record of browserReceipts(turn, 'lead')) {
    steps.push({ text: '接话短句' })
    steps.push({ text: record.label, color: statusColor(record.phase) })
  }
  for (const record of browserReceipts(turn)) {
    steps.push({ text: record.manual ? '手动重听' : '自动播报' })
    steps.push({ text: record.label, color: statusColor(record.phase) })
  }
  if (
    local &&
    local.sessionId === turn.session.id &&
    turn.responses.some((r) => r.id === local.messageId && r.turnId === input.id)
  ) {
    steps.push({
      text: local.part === 'lead' ? '接话短句' : local.source === 'manual' ? '本机重听' : '本机播报',
    })
    steps.push({ text: phase[local.phase], color: statusColor(local.phase) })
  }
  return steps
}

function Policy({ turn, state }: { turn: Turn; state: State }) {
  const tr = useT()
  const intents = ordered(turn).filter((i) => i.status !== 'provisional')
  if (!intents.length) {
    const info = turn.input.caseInfo
    if (info?.recognition?.decision === 'low' || info?.recognition?.decision === 'conflict')
      return <Flow steps={[{ text: '转写待确认', color: 'orange' }, { text: '待补充' }]} />
    if (info?.safety?.injection) return <Flow steps={[{ text: '已拦截', color: 'red' }]} />
    const decision = orchestration(turn)
    return <Flow steps={[{ text: decision.source }, { text: controlLabels[decision.kind] }]} />
  }
  return (
    <div>
      {intents.map((i) => {
        const steps: Item[] = [
          {
            text: i.type === 'unknown' ? '未匹配业务' : intentName(state, i),
            literal: i.type !== 'unknown',
            value: i.confidence >= 0 && i.confidence <= 1 ? Math.round(i.confidence * 100) + '%' : undefined,
          },
        ]
        if (Object.hasOwn(risk, i.risk))
          steps.push({ text: risk[i.risk], color: i.risk === 'low' ? undefined : 'orange' })
        if (
          turn.events.some(
            (e) => e.intentId === i.id && e.type === 'capability.matched' && e.data.approval === true,
          )
        )
          steps.push({ text: '需审批' })
        steps.push({ text: statuses[i.status] || i.status, color: statusColor(i.status) })
        return (
          <div key={i.id}>
            <Flow steps={steps} />
            {i.reason && (i.status === 'missing' || i.status === 'blocked') && <p>{tr(i.reason)}</p>}
          </div>
        )
      })}
    </div>
  )
}

type Props = Pick<PageProps, 'state' | 'go' | 'messageId'> & {
  userId?: string
  session?: Session
  playback?: PlaybackEvent
  recognizing?: boolean
  followLatest?: () => void
}

function showPath(session: Session, inputId: string, playback?: PlaybackEvent) {
  openVoicePath(session.id, inputId)
  // Keep studio playback in this tab. It cannot create a customer receipt
  // or overwrite records in the exported trace.
  if (
    playback &&
    playback.source !== 'manual' &&
    playback.sessionId === session.id &&
    session.messages.some((r) => r.id === playback.messageId && r.turnId === inputId)
  )
    seedVisitState('voice.path.local', { id: inputId, phase: phase[playback.phase], part: playback.part })
}

function TurnPanel({
  session,
  state,
  go,
  messageId,
  voice,
  policy,
  playback,
  followLatest,
}: Props & { session: Session; voice: boolean; policy: boolean }) {
  const tr = useT()
  const [pinned, pin] = useVisitState<string | undefined>('board.turn.' + threadKey(session), undefined)
  const turns = useMemo(
    () =>
      buildTurns({ sessions: [session], tasks: state.tasks, events: state.events, badCases: state.badCases }),
    [session, state.tasks, state.events, state.badCases],
  )
  const selected = followLatest ? messageId : pinned
  // An unknown deep link must never show a newer customer's evidence.
  const index = selected
    ? turns.findIndex((t) => t.input.id === selected || t.responses.some((r) => r.id === selected))
    : 0
  const turn = turns[index]
  function move(to?: Turn) {
    if (!followLatest) pin(to?.input.id)
    else if (to) openMessage(session.id, to.input.id)
    else followLatest()
  }
  if (!turn)
    return (
      <p className="board-empty">
        {tr(selected ? '没有关联的轮次事件' : '等待客户输入')}
        {selected && <button onClick={() => move()}>{tr('跟随最新')}</button>}
      </p>
    )
  const job = primaryTask(turn.jobs)
  const steps = voice ? voiceSteps(turn, playback) : []
  return (
    <>
      <div className="board-turn">
        {turns.length > 1 && (
          <button
            type="button"
            aria-label={tr('上一轮')}
            disabled={index === turns.length - 1}
            onClick={() => move(turns[index + 1])}
          >
            <ChevronLeft size={16} />
          </button>
        )}
        <strong>{tr('第 {n} 轮').replace('{n}', String(turn.ordinal))}</strong>
        {turns.length > 1 && (
          <button
            type="button"
            aria-label={tr('下一轮')}
            disabled={!index}
            onClick={() => move(turns[index - 1])}
          >
            <ChevronRight size={16} />
          </button>
        )}
        <span className="ellipsis" title={messageText(turn.input)}>
          {messageText(turn.input)}
        </span>
        {selected && (
          <button type="button" onClick={() => move()}>
            {tr('跟随最新')}
          </button>
        )}
      </div>
      <div className="board-rows" key={turn.input.id}>
        {voice && (
          <div role="group" className="board-voice" aria-label={tr('语音处理')}>
            <AudioLines size={16} aria-hidden />
            {steps.length ? <Flow steps={steps} /> : tr('本轮暂无语音记录')}
          </div>
        )}
        {policy && (
          <div role="group" className="board-policy" aria-label={tr('对话策略')}>
            <ShieldCheck size={16} aria-hidden />
            <Policy state={state} turn={turn} />
          </div>
        )}
        <div className="board-actions">
          <button onClick={() => showPath(turn.session, turn.input.id, playback)}>
            {tr('运行链路图')} <ArrowUpRight size={13} />
          </button>
          {job && (
            <button onClick={() => go('executions', job.id)}>
              {tr('关联任务')} · {tr(statuses[job.status] || job.status)} <ArrowUpRight size={13} />
            </button>
          )}
          {turn.input.inherited ? (
            tr('继承记录')
          ) : (
            <button
              onClick={() => {
                go('quality', turn.input.id, 'metrics')
                seedVisitState('turn.tuning', true)
              }}
            >
              {tr(turn.issue ? '已收录 Badcase' : turn.review ? '复核通过' : '复盘本轮')}{' '}
              <ArrowUpRight size={13} />
            </button>
          )}
        </div>
      </div>
    </>
  )
}

export function SessionSignals(props: Props) {
  const tr = useT()
  const voice = useDisplaySwitch('board-voice', props.userId)
  const policy = useDisplaySwitch('board-policy', props.userId)
  const { session, messageId, playback } = props
  const selected =
    voice.enabled || policy.enabled
      ? undefined
      : session?.messages.findLast((m) => (messageId ? m.id === messageId : m.role === 'user'))
  const input = selected?.role === 'user' ? selected.id : selected?.turnId
  return (
    <section className="session-board" aria-label={tr('对话看板')}>
      <div className="board-switches">
        <strong>{tr('对话看板')}</strong>
        {session && input && (
          <button className="board-path" onClick={() => showPath(session, input, playback)}>
            <Waypoints size={14} />
            {tr('运行链路图')}
          </button>
        )}
        <EffectSwitch {...voice} icon={AudioLines} label="语音处理" />
        <EffectSwitch {...policy} icon={ShieldCheck} label="对话策略" />
      </div>
      {voice.enabled && props.recognizing && (
        <p role="status" className="board-live">
          {tr('正在转写')}
        </p>
      )}
      {(voice.enabled || policy.enabled) &&
        (props.session ? (
          <TurnPanel
            {...props}
            key={threadKey(props.session)}
            session={props.session}
            voice={voice.enabled}
            policy={policy.enabled}
          />
        ) : (
          <p className="board-empty">{tr('等待客户输入')}</p>
        ))}
    </section>
  )
}
