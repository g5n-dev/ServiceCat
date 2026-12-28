import { RangeInput } from './RangeInput'
import { useT } from './i18n'
import { useEffect, useRef, useState } from 'react'
import { Activity, ChevronLeft, ChevronRight, Pause, Play, RotateCcw, UserRound } from 'lucide-react'
import type { EventRecord, Session } from '../shared'
import { channels, Json, Modal, stamp } from './ui'
import { clock, label } from './OperationControls'

export default function Replay({
  session,
  events,
  close,
}: {
  session: Session
  events: EventRecord[]
  close: () => void
}) {
  const tr = useT()
  const [sequence] = useState(() =>
    [
      ...session.messages.map((m) => ({
        id: m.id,
        at: m.createdAt,
        role: { user: session.name, assistant: tr('智能体'), operator: tr('人工客服'), system: tr('系统') }[
          m.role
        ],
        name: m.text || tr('附件'),
        data: undefined,
      })),
      ...events.map((e) => ({ id: e.id, at: e.time, role: label(e, tr), name: e.type, data: e.data })),
    ].sort((a, b) => a.at - b.at),
  )
  const [index, jump] = useState(0)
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
        {tr(channels[session.channel])} · {session.id} {tr('· 按步骤回放历史记录，不重新调用模型或接口。')}
      </p>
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
        <section>
          <time>{clock(current.at)}</time>
          <h2>{current.role}</h2>
          <p>{current.name}</p>
          {current.data && <Json value={current.data} />}
        </section>
      </div>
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
