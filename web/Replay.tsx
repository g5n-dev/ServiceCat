import { DialogueText } from './DialogueText'
import { DialogueScope } from './DialogueScope'
import { ReplayButton } from './IntentSignals'
import { RangeInput } from './RangeInput'
import { useT } from './i18n'
import { useEffect, useRef, useState, useMemo } from 'react'
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  RotateCcw,
  UserRound,
  ArrowUpRight,
} from 'lucide-react'
import { type EventRecord, type Session, type State } from '../shared'
import { Json, Modal, stamp, type PageProps } from './ui'
import { clock, label } from './OperationControls'
import { inquiryName } from './OrderInquiry'
import { receiptTitles } from './OrderFlowOutcome'
import { phoneSummary } from './phoneView'

export default function Replay({
  session,
  events,
  state,
  user,
  focus,
  refresh,
  close,
}: {
  session: Session
  state: State
  user: PageProps['user']
  events: EventRecord[]
  focus?: string
  refresh?: () => void
  close: () => void
}) {
  const tr = useT()
  const sequence = useMemo(() => {
    // A later approval can change the inquiry outcome. Preserve the exact
    // reply and only identify the subject of unambiguous single-intent turns.
    const subjects = new Map<string, string>()
    for (const intent of session.intents) {
      if (!intent.messageId) continue
      const subject = inquiryName(intent)
      subjects.set(intent.messageId, subjects.has(intent.messageId) || !subject ? '' : tr(subject))
    }
    return [
      ...session.messages.map((m) => ({
        id: m.id,
        message: m,
        at: m.createdAt,
        role: m.outcome
          ? tr(receiptTitles[m.outcome])
          : {
              user: session.name,
              assistant: (m.turnId && subjects.get(m.turnId)) || tr('智能体'),
              operator: tr('人工客服'),
              system: tr('系统'),
            }[m.role],
        name: m.text || tr('附件'),
        data: undefined,
      })),
      ...events.map((e) => ({
        id: e.id,
        at: e.time,
        role: label(e, tr),
        name: e.type,
        data: e.data,
        message: undefined,
      })),
    ].sort((a, b) => a.at - b.at)
  }, [session, events, tr])
  const [index, jump] = useState(() =>
    focus
      ? Math.max(
          0,
          sequence.findIndex((step) => step.id === focus),
        )
      : 0,
  )
  const [playing, play] = useState(false)
  const [speed, setSpeed] = useState(1)
  const active = useRef<HTMLButtonElement>(null)
  const current = sequence[index]
  const finished = index === sequence.length - 1
  useEffect(() => {
    active.current?.scrollIntoView({ block: 'nearest' })
    if (!playing || finished) return
    const timer = setTimeout(() => jump((n) => n + 1), 950 / speed)
    return () => clearTimeout(timer)
  }, [playing, index, speed, finished])
  return (
    <Modal title={tr('会话回放 · ') + session.name} onClose={close} width={740}>
      <p className="muted">
        {phoneSummary(session, tr)} · {session.id} {tr('· 按步骤回放历史记录，不重新调用模型或接口。')}
      </p>
      {refresh && (
        <div role="status">
          <button className="op-link" onClick={refresh}>
            {tr('查看最新核实结果')}
            <ArrowUpRight size={13} />
          </button>
        </div>
      )}
      <DialogueScope session={session} state={state} user={user} onNavigate={close}>
        <ReplayButton
          session={session}
          state={state}
          source={current?.id}
          beforeOpen={() => play(false)}
          onNavigate={close}
        />
        <div className="op-replay">
          <div>
            {sequence.map((step, n) => (
              <button
                key={step.id}
                aria-pressed={index === n}
                ref={index === n ? active : null}
                onClick={() => {
                  jump(n)
                  play(false)
                }}
              >
                {step.data ? <Activity size={14} /> : <UserRound size={14} />}
                <span className="ellipsis">{step.role}</span>
                <time>{stamp(step.at, true)}</time>
              </button>
            ))}
          </div>
          <section onClickCapture={() => play(false)}>
            <time>{clock(current.at)}</time>
            <h2>{current.role}</h2>
            <p>
              {current.message ? (
                <DialogueText message={current.message} fallback={current.name} />
              ) : (
                current.name
              )}
            </p>
            {current.data && <Json value={current.data} />}
          </section>
        </div>
      </DialogueScope>
      <RangeInput
        aria-label={tr('回放进度')}
        className="op-scrubber"
        aria-valuetext={index + 1 + ' / ' + sequence.length}
        value={index}
        min={0}
        max={sequence.length - 1}
        onChange={(e) => {
          play(false)
          jump(Number(e.target.value))
        }}
      />
      <div className="between">
        <span className="muted">
          {index + 1} / {sequence.length}
        </span>
        <div className="row">
          <button
            className="icon-btn"
            aria-label={tr('上一步')}
            disabled={!index}
            onClick={() => {
              play(false)
              jump(index - 1)
            }}
          >
            <ChevronLeft size={18} />
          </button>
          <button
            className="btn primary"
            onClick={() => {
              if (finished) {
                jump(0)
                play(true)
              } else play(!playing)
            }}
          >
            {finished ? (
              <>
                <RotateCcw size={15} />
                {tr('重播')}
              </>
            ) : playing ? (
              <>
                <Pause size={15} />
                {tr('暂停')}
              </>
            ) : (
              <>
                <Play size={15} />
                {tr('播放')}
              </>
            )}
          </button>
          <button
            className="icon-btn"
            aria-label={tr('下一步')}
            disabled={finished}
            onClick={() => {
              play(false)
              jump(index + 1)
            }}
          >
            <ChevronRight size={18} />
          </button>
        </div>
        <select aria-label={tr('播放速度')} value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
          {[0.5, 1, 2, 4].map((s) => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </select>
      </div>
    </Modal>
  )
}
