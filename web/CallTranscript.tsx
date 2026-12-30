import { TurnProgress } from './TurnProgress'
import { useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ChevronRight,
  List,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Square,
  Volume2,
  Waypoints,
} from 'lucide-react'
import type { Message } from '../shared'
import { useT } from './i18n'
import { InterruptedReply } from './InterruptedReply'
import { StreamingText } from './streamingTokens'
import { stamp } from './ui'
import { phases } from './CallSignals'
import type { PlaybackEvent } from './voicePlayback'

export function useCallPlayback(sessionId: string) {
  const [log, setLog] = useState<{ latest: PlaybackEvent; events: Map<string, PlaybackEvent> }>()
  function onPlayback(event: PlaybackEvent) {
    setLog((prior) => {
      const events = new Map(prior?.latest.sessionId === event.sessionId ? prior.events : undefined)
      events.delete(event.messageId)
      events.set(event.messageId, event)
      if (events.size > 64) events.delete(events.keys().next().value!)
      return { latest: event, events }
    })
  }
  return { onPlayback, activity: log?.latest.sessionId === sessionId ? log : undefined }
}

export function PauseButton({
  activity,
  pause,
}: {
  activity?: PlaybackEvent
  pause: (active: boolean) => void
}) {
  const tr = useT()
  if (activity?.phase !== 'playing' && !activity?.manualPause) return null
  const Icon = activity.manualPause ? Play : Pause
  const label = tr(activity.manualPause ? '继续播放' : '暂停播放')
  return (
    <button
      className="btn"
      type="button"
      title={label}
      aria-label={label}
      onClick={() => pause(!activity.manualPause)}
    >
      <Icon size={15} aria-hidden />
      <span>{label}</span>
    </button>
  )
}

type Controls = {
  disabled: boolean
  replay: (message: Message) => void
  pause: (active: boolean) => void
  stop: () => void
  events?: Map<string, PlaybackEvent>
}
export function ReadButton({
  message,
  controls,
  inCall = false,
}: {
  message: Message
  controls: Controls
  inCall?: boolean
}) {
  const tr = useT()
  if ((message.role !== 'assistant' && !message.outcome) || message.streaming || !message.text) return null
  const item = controls.events?.get(message.id)
  const active = item && ['synthesizing', 'playing', 'paused'].includes(item.phase)
  const retry = !inCall && item?.phase === 'failed'
  const label = tr(active ? '停止播放' : retry ? '重试朗读' : inCall ? '朗读文字' : '朗读')
  const Icon = active ? Square : retry ? RotateCcw : Volume2
  return (
    <span className="guest-read" data-phase={item?.phase}>
      {item && (
        <span role="status">
          {item.part === 'lead' && tr('接话短句') + ' · '}
          {tr(phases[item.phase][0])}
        </span>
      )}
      {!inCall && <PauseButton activity={item} pause={controls.pause} />}
      {(!inCall || !active) && (
        <button
          type="button"
          title={label}
          aria-label={label}
          disabled={controls.disabled}
          onClick={() => (active ? controls.stop() : controls.replay(message))}
        >
          <Icon size={15} aria-hidden />
          {(retry || inCall) && label}
        </button>
      )}
    </span>
  )
}

const roles = { assistant: '智能客服', user: '我', operator: '人工客服', system: '处理结果' }

export function CallTranscript({
  messages,
  controls,
  interim,
}: {
  messages: Message[]
  controls: Controls
  interim: string
}) {
  const tr = useT('support')
  const [progress, setProgress] = useState(false)
  const [away, setAway] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const jump = useRef<string>(undefined)
  const positions = useRef<{ record?: number; progress?: number }>({})
  const mode = progress ? 'progress' : 'record'
  const turns = messages.filter((m) => m.role === 'user')
  const answers = new Map<string, Message[]>()
  if (progress)
    for (const message of messages) {
      if (!message.voiceReplyTo) continue
      const list = answers.get(message.voiceReplyTo) ?? []
      list.push(message)
      answers.set(message.voiceReplyTo, list)
    }
  function follow() {
    const el = scroll.current
    if (el && positions.current[mode] === undefined) el.scrollTop = el.scrollHeight
  }
  function remember() {
    const el = scroll.current
    if (!el) return
    const reading = el.scrollHeight - el.clientHeight - el.scrollTop > 32
    positions.current[mode] = reading ? el.scrollTop : undefined
    setAway(reading)
  }
  useLayoutEffect(() => {
    const el = scroll.current!
    const id = jump.current
    jump.current = undefined
    const row =
      id && el.querySelector<HTMLElement>('[data-row="' + messages.findIndex((m) => m.id === id) + '"]')
    if (row) {
      el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - 4
      row.focus({ preventScroll: true })
    } else el.scrollTop = positions.current[mode] ?? el.scrollHeight
    remember()
  }, [mode])
  useLayoutEffect(follow, [messages, interim, controls.events])
  return (
    <section className="guest-log" aria-label={tr('本次通话')}>
      <div className="guest-log-title">
        <h2>{tr(progress ? '处理进度' : '通话记录')}</h2>
        {!!turns.length && (
          <button type="button" onClick={() => setProgress(!progress)}>
            {progress ? <List size={15} /> : <Waypoints size={15} />}
            {tr(progress ? '通话记录' : '处理进度')}
          </button>
        )}
      </div>
      <div className="guest-log-scroll" ref={scroll} onScroll={remember}>
        {!messages.length && !interim && (
          <div className="guest-log-empty">
            <Mic size={21} />
            {tr('说出您的问题，这里会显示转写、进度和回复。')}
          </div>
        )}
        {progress
          ? turns.map((input) => {
              const replies = answers.get(input.id)
              return (
                <button
                  className="guest-flow-turn"
                  type="button"
                  key={input.id}
                  onClick={() => {
                    jump.current = input.id
                    setProgress(false)
                  }}
                >
                  <span>{stamp(input.createdAt)}</span>
                  <strong className="ellipsis">{input.text || tr('[附件]')}</strong>
                  <ChevronRight size={15} />
                  <TurnProgress message={input} />
                  <InterruptedReply message={input} />
                  {replies?.map((m) => {
                    const event = controls.events?.get(m.id)
                    return (
                      <span className="guest-flow-result" key={m.id}>
                        {tr(
                          m.streaming
                            ? '正在生成回复'
                            : m.interrupted
                              ? '已打断 · 回复片段'
                              : m.role === 'system'
                                ? '处理结果'
                                : '已回复',
                        )}
                        {event &&
                          ' · ' +
                            (event.part === 'lead' ? tr('接话短句') + ' · ' : '') +
                            tr(phases[event.phase][0])}
                      </span>
                    )
                  })}
                </button>
              )
            })
          : messages.map((m, index) => (
              <article key={m.id} data-row={index} data-speaker={m.role} tabIndex={-1}>
                <div>
                  <strong>{tr(roles[m.role])}</strong>
                  <time>{stamp(m.createdAt)}</time>
                  <InterruptedReply message={m} />
                </div>
                <p>
                  {m.streaming ? (
                    <StreamingText message={m} follow={follow} fallback={tr('正在生成回复')} />
                  ) : (
                    m.text || tr('[附件]')
                  )}
                </p>
                <TurnProgress message={m} />
                <ReadButton message={m} controls={controls} inCall />
              </article>
            ))}
        {!progress && interim && (
          <article data-speaker="user" className="guest-interim">
            <div>
              <Mic size={14} />
              {tr('正在转写')}
            </div>
            <p>{interim}</p>
          </article>
        )}
      </div>
      {away && (
        <button
          className="guest-log-latest"
          type="button"
          onClick={() => {
            positions.current[mode] = undefined
            follow()
            remember()
          }}
        >
          <ArrowDown size={14} />
          {tr('回到最新')}
        </button>
      )}
    </section>
  )
}
