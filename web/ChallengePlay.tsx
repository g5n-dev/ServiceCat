import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowRight,
  BadgeCheck,
  Check,
  CircleAlert,
  CircleHelp,
  Flag,
  Headphones,
  Keyboard,
  LoaderCircle,
  MessageSquare,
  Paperclip,
  RefreshCw,
  Route,
  SkipForward,
  Sparkles,
  Trophy,
  Undo2,
  X,
} from 'lucide-react'
import {
  issueOptions,
  type Issue,
  type Judgment,
  type Mission,
  type ReviewItem,
  type Verdict,
} from '../challenges'
import type { Message, Session } from '../shared'
import { useT } from './i18n'
import { ResultCard } from './ResultCard'
import { api, ApiError, Avatar } from './ui'
import './challenge-play.css'

type Props = {
  sessions: Session[]
  mission: Mission
  userId: string
  onClose: () => void
  onUpdate: (m: Mission) => void
  onNext?: () => void
}
const choices = [
  { key: '1', verdict: 'pass', label: '通过', Icon: Check },
  { key: '2', verdict: 'fail', label: '有问题', Icon: Flag },
  { key: '3', verdict: 'unsure', label: '待复核', Icon: CircleHelp },
] as const
const issues = Object.keys(issueOptions) as Issue[]
const shortcut = /Mac|iPad|iPhone/.test(navigator.platform) ? '⌘' : 'Ctrl'
const scoreRule = '判断及问题类型与最终结论一致得 10 分，待复核不计分。'
const idleLimit = 60_000
const durationLimit = 3_600_000
// Only a time total per pending question survives a skip. Neither the
// interaction stream nor a wall-clock start time needs to leave this tab.
function useReviewTime(itemId?: string) {
  const totals = useRef(new Map<string, number>())
  const pause = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    if (!itemId) return
    let start: number | undefined
    let lastInteraction = 0
    function stop() {
      if (start === undefined || !itemId) return
      const end = Math.min(performance.now(), lastInteraction + idleLimit)
      totals.current.set(itemId, (totals.current.get(itemId) || 0) + Math.max(0, end - start))
      start = undefined
    }
    function activity() {
      if (document.hidden || !document.hasFocus()) return stop()
      const now = performance.now()
      if (now - lastInteraction > idleLimit) stop()
      start ??= now
      lastInteraction = now
    }
    pause.current = stop
    activity()
    const events = ['keydown', 'pointerdown', 'scroll', 'input', 'visibilitychange']
    for (const event of events) document.addEventListener(event, activity, true)
    window.addEventListener('focus', activity)
    window.addEventListener('blur', stop)
    return () => {
      stop()
      for (const event of events) document.removeEventListener(event, activity, true)
      window.removeEventListener('focus', activity)
      window.removeEventListener('blur', stop)
      pause.current = () => {}
    }
  }, [itemId])
  return {
    take(id: string) {
      pause.current()
      return Math.min(durationLimit, Math.max(1, Math.round(totals.current.get(id) || 0)))
    },
    clear(id: string) {
      totals.current.delete(id)
    },
  }
}
const personalVote = (item: ReviewItem, userId: string) => item.votes.find((v) => v.by === userId)
function pending(mission: Mission, userId: string) {
  return mission.items.filter((item) => item.assigned.includes(userId) && !personalVote(item, userId))
}
// IDs are stable across responses. Never infer the next question from a
// changing array index, especially after skipping or a concurrent submission.
function order(mission: Mission, userId: string, previous: string[] = []) {
  const ids = new Set(pending(mission, userId).map((item) => item.id))
  const kept = previous.filter((id) => ids.delete(id))
  return [...kept, ...ids]
}
function Files({ message }: { message: Message }) {
  return message.attachments?.length ? (
    <div className="chp-files">
      {message.attachments.map((file, i) => (
        <a key={i} href={file.url} download={file.name}>
          <Paperclip size={13} />
          {file.name}
        </a>
      ))}
    </div>
  ) : null
}
// Read only messages that predate this input from the staff member's current
// session view. Never include later messages or another reviewer's notes.
function PriorMessages({ item, sessions }: { item: ReviewItem; sessions: Session[] }) {
  const tr = useT()
  if (item.ordinal === 1) return null
  const messages = sessions.find((s) => s.id === item.sessionId)?.messages
  const end = messages?.findIndex((m) => m.id === item.messageId) ?? -1
  if (!messages || end <= 0) return null
  const earlier = messages
    .slice(Math.max(0, end - 10), end)
    .filter((m) => m.role !== 'system' && !m.streaming && m.text)
    .slice(-4)
  if (!earlier.length) return null
  return (
    <details key={item.id} className="chp-before">
      <summary aria-keyshortcuts="C">
        <b>{tr('查看上文')}</b>
        <kbd>C</kbd>
        <span className="ellipsis">{earlier.at(-1)?.text}</span>
      </summary>
      {earlier.map((m) => (
        <p key={m.id}>
          <strong>{tr(m.role === 'user' ? '客户' : m.role === 'operator' ? '坐席' : '智能体')}</strong>　
          {m.text}
        </p>
      ))}
    </details>
  )
}
function Conversation({ item, sessions }: { item: ReviewItem; sessions: Session[] }) {
  const tr = useT()
  return (
    <article className="chp-conversation">
      <PriorMessages sessions={sessions} item={item} />
      <section className="chp-prompt">
        <h3>
          <MessageSquare size={16} />
          {tr('用户原话')}
        </h3>
        {item.input.text && <p>{item.input.text}</p>}
        <Files message={item.input} />
      </section>
      <section className="chp-intent">
        <h3>
          <Route size={15} />
          {tr('识别意图')}
        </h3>
        {item.intents.length ? (
          <ol>
            {item.intents.map((intent, n) => (
              <li key={n}>
                {n > 0 && <ArrowRight size={13} />}
                <code>{intent === 'unknown' ? tr('未匹配') : intent}</code>
              </li>
            ))}
          </ol>
        ) : (
          <span>{tr('没有识别到意图')}</span>
        )}
      </section>
      <section className="chp-responses" aria-label={tr('本轮回复')}>
        {item.responses.map((m) => (
          <div key={m.id} className="chp-reply">
            <h3>
              {m.role === 'assistant' ? (
                <Avatar size={24} />
              ) : m.role === 'operator' ? (
                <Headphones size={17} />
              ) : (
                <BadgeCheck size={17} />
              )}
              {tr(m.role === 'assistant' ? '智能体回复' : m.role === 'operator' ? '人工回复' : '执行反馈')}
            </h3>
            {m.text && <p>{m.text}</p>}
            <Files message={m} />
            {m.card && <ResultCard card={m.card} />}
          </div>
        ))}
        {!item.responses.length && <p className="muted">{tr('本轮没有回复记录')}</p>}
      </section>
    </article>
  )
}
function Summary({ mission, userId, batch }: { mission: Mission; userId: string; batch: number }) {
  const tr = useT()
  const mine = mission.items.filter((item) => item.assigned.includes(userId))
  return (
    <section className="chp-summary">
      <div className="chp-medal">
        <Trophy size={36} />
      </div>
      <h2>{tr('挑战完成')}</h2>
      <p>
        {tr('已提交全部判断')} · {mission.done} / {mission.mine}
      </p>
      {!!batch && (
        <span className="chp-achievement">
          <BadgeCheck size={16} />
          {tr('本次连续标注')} <b>{batch}</b>
        </span>
      )}
      <div className="chp-final-score">
        <b>{mission.points}</b>
        <span>{tr('本次积分')}</span>
      </div>
      <div className="chp-stats">
        {choices.map(({ Icon, verdict, label }) => (
          <div key={verdict}>
            <span>
              <Icon size={15} />
              {tr(label)}
            </span>
            <b>{mine.filter((item) => personalVote(item, userId)?.verdict === verdict).length}</b>
          </div>
        ))}
      </div>
      {mine.some((i) => !i.result) && <p>{tr('部分题目还没有最终结论，积分将在判定后更新。')}</p>}
      <small>{tr(scoreRule)}</small>
    </section>
  )
}
function KeyGuide() {
  const tr = useT()
  return (
    <aside className="chp-guide" aria-label={tr('答题快捷键')}>
      {[
        ['1', '通过'],
        ['2', '有问题'],
        ['3', '待复核'],
        ['S', '跳过'],
        ['R', '回看跳题'],
        ['C', '查看上文'],
        [shortcut + ' ↵', '提交并继续'],
        ['Esc', '返回判断'],
      ].map(([key, label]) => (
        <span key={key}>
          <kbd>{key}</kbd>
          {tr(label)}
        </span>
      ))}
      <p>{tr('按 2 后按 1–4 直接提交问题。需要说明时，点选原因再填写。')}</p>
    </aside>
  )
}

type Draft = { issue?: Issue; note: string }
type Feedback =
  | { kind: 'answered'; verdict: Verdict; issue?: Issue; points: number }
  | { kind: 'skipped' | 'refreshed' | 'returned' }
type Failure = { message: string; kind: 'retry' | 'refresh' | 'exit'; judgment?: Judgment; activeMs?: number }
export function ChallengePlay({ mission, sessions, userId, onClose, onUpdate, onNext }: Props) {
  const tr = useT()
  const dialog = useRef<HTMLDialogElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const live = useRef(false)
  const lock = useRef(false)
  const digitDown = useRef('')
  const [owner] = useState(() => ({ userId, missionId: mission.id }))
  const [queue, setQueue] = useState(() => order(mission, userId))
  const [skipped, postpone] = useState<string[]>([])
  const [feedback, notify] = useState<Feedback>()
  const [drafts, updateDrafts] = useState<Record<string, Draft>>({})
  const [batch, count] = useState(0)
  const [showKeys, toggleKeys] = useState(false)
  const [editing, edit] = useState(false)
  const [quitting, quit] = useState(false)
  const [submitting, submit] = useState<'refresh' | Verdict>()
  const [failure, warn] = useState<Failure>()
  const validOwner = owner.userId === userId && owner.missionId === mission.id
  const outstanding = pending(mission, userId)
  const current = validOwner ? outstanding.find((item) => item.id === queue[0]) : undefined
  const finished = validOwner && mission.mine > 0 && mission.done === mission.mine && !outstanding.length
  const stopped = !validOwner || mission.closed || !mission.mine || failure?.kind === 'exit'
  const changed = !finished && (!current || stopped || failure?.kind === 'refresh')
  const busy = !!submitting
  const url = '/challenges/' + encodeURIComponent(mission.id)
  const complete = finished && !changed
  const canSkip = outstanding.length > 1
  const revisit = skipped.find((id) => id !== current?.id && outstanding.some((i) => i.id === id))
  const draft = (current && drafts[current.id]) || { note: '' }
  const hasDraft = Object.entries(drafts).some(
    ([id, d]) => (d.issue || d.note.trim()) && outstanding.some((i) => i.id === id),
  )
  const timer = useReviewTime(busy || quitting || changed || complete ? undefined : current?.id)
  const milestone = batch >= 3 && (batch === 3 || batch % 5 === 0)
  const fast = !draft.issue && !draft.note.trim()
  function write(d: Draft) {
    if (current) updateDrafts((all) => ({ ...all, [current.id]: d }))
  }
  const personal = mission.items.filter((item) => item.assigned.includes(userId))
  const number = personal.findIndex((item) => item.id === current?.id) + 1
  useLayoutEffect(() => {
    const node = dialog.current!
    live.current = true
    node.showModal()
    node.focus({ preventScroll: true })
    const release = (e: Event) => {
      if (!(e instanceof globalThis.KeyboardEvent) || e.key === digitDown.current) digitDown.current = ''
    }
    window.addEventListener('keyup', release, true)
    window.addEventListener('blur', release)
    return () => {
      window.removeEventListener('keyup', release, true)
      window.removeEventListener('blur', release)
      live.current = false
      node.close()
    }
  }, [])
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0
  }, [current?.id, complete, changed])
  useLayoutEffect(() => {
    const node = dialog.current!
    if (!node.contains(document.activeElement) || document.activeElement?.matches(':disabled'))
      node.focus({ preventScroll: true })
  }, [current?.id, complete, changed, editing, busy, quitting])
  function reset() {
    edit(false)
    quit(false)
    toggleKeys(false)
    warn(undefined)
  }
  function close() {
    if (lock.current) return
    if (!changed && !complete && hasDraft) quit(true)
    else onClose()
  }
  function back() {
    if (lock.current) return
    if (quitting) quit(false)
    else if (showKeys) toggleKeys(false)
    else if (editing && !changed) {
      edit(false)
      warn(undefined)
    } else close()
  }
  function skip() {
    if (!current || lock.current || !canSkip || changed || editing || quitting) return
    const ids = order(mission, userId, queue)
    postpone((old) => (old.includes(current.id) ? old : [...old, current.id]))
    setQueue([...ids.slice(1), current.id])
    notify({ kind: 'skipped' })
    reset()
  }
  function returnToSkipped() {
    if (!current || lock.current || !revisit || changed || editing || quitting) return
    setQueue([revisit, ...order(mission, userId, queue).filter((id) => id !== revisit)])
    notify({ kind: 'returned' })
    reset()
  }
  async function send(judgment?: Judgment, retryMs?: number) {
    if (lock.current || !validOwner || stopped || complete || quitting) return
    if (judgment && (!current || changed)) return
    const itemId = current?.id
    lock.current = true
    const activeMs = judgment && itemId ? (retryMs ?? timer.take(itemId)) : undefined
    submit(judgment?.verdict || 'refresh')
    warn(undefined)
    try {
      const signal = AbortSignal.timeout(15000)
      const next = judgment
        ? await api<Mission>(url + '/vote', { itemId, ...judgment, activeMs }, 'POST', signal)
        : await api<Mission>(url, undefined, 'GET', signal)
      if (!live.current) return
      if (next.id !== mission.id) throw Error('挑战已变化，请退出后重新进入。')
      if (judgment) {
        const voted = next.items.find((item) => item.id === itemId)
        const vote = voted && personalVote(voted, userId)
        if (!vote) {
          warn({ kind: 'refresh', message: '未能确认本题的提交结果，请刷新核对。' })
          return
        }
        // Other reviewers may have resolved earlier items during this request.
        const match =
          vote.verdict !== 'unsure' &&
          voted.result?.verdict === vote.verdict &&
          (voted.result.origin !== 'manual' || voted.result.issue === vote.issue)
        const points = voted.earned ?? (match ? Math.min(10, Math.max(0, next.points - mission.points)) : 0)
        timer.clear(voted.id)
        updateDrafts((all) => {
          const next = { ...all }
          delete next[voted.id]
          return next
        })
        count((n) => n + 1)
        notify({ kind: 'answered', verdict: vote.verdict, issue: vote.issue, points })
      } else notify({ kind: 'refreshed' })
      setQueue(order(next, userId, queue))
      reset()
      onUpdate(next)
    } catch (error) {
      if (!live.current) return
      const status = error instanceof ApiError ? error.status : 0
      const kind =
        status === 401 || status === 403 || status === 404
          ? 'exit'
          : status === 409 || !judgment
            ? 'refresh'
            : 'retry'
      warn({
        message: error instanceof Error ? error.message : '提交失败，请重试。',
        kind,
        judgment,
        activeMs,
      })
    } finally {
      lock.current = false
      if (live.current) submit(undefined)
    }
  }
  function choose(verdict: Verdict) {
    if (lock.current || editing || quitting || changed || !current) return
    toggleKeys(false)
    if (verdict === 'fail') {
      edit(true)
      warn(undefined)
    } else void send({ verdict }, failure?.judgment?.verdict === verdict ? failure.activeMs : undefined)
  }
  function confirm() {
    if (editing && draft.issue)
      void send(
        { verdict: 'fail', issue: draft.issue, note: draft.note.trim() || undefined },
        failure?.activeMs,
      )
  }
  function keyDown(e: KeyboardEvent<HTMLDialogElement>) {
    if (
      e.nativeEvent.isComposing ||
      e.repeat ||
      e.altKey ||
      (e.shiftKey && e.key !== '?') ||
      quitting ||
      busy ||
      changed ||
      !current
    )
      return
    if (e.ctrlKey || e.metaKey) {
      if (editing && e.key === 'Enter') {
        e.preventDefault()
        confirm()
      }
      return
    }
    if (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]')) return
    const key = e.key.toLowerCase()
    if (key === '?') {
      e.preventDefault()
      toggleKeys(!showKeys)
      if (body.current) body.current.scrollTop = 0
      return
    }
    if (key === 'c') {
      const before = body.current?.querySelector<HTMLDetailsElement>('details.chp-before')
      if (before) {
        e.preventDefault()
        before.open = !before.open
        before.scrollIntoView({ block: 'start' })
      }
      return
    }
    if (/^[1-4]$/.test(key)) {
      e.preventDefault()
      // A held or overlapping key must never carry into another action.
      if (digitDown.current) return
      digitDown.current = key
      if (editing) {
        const issue = issues[Number(key) - 1]
        if (!issue) return
        write({ ...draft, issue })
        warn(undefined)
        // Once a reviewer starts a manual report, keep that path explicit.
        if (fast) void send({ verdict: 'fail', issue })
        return
      }
    }
    if (editing) return
    const choice = choices.find((c) => c.key === e.key)
    if (choice) {
      e.preventDefault()
      choose(choice.verdict)
    } else if (key === 's') {
      e.preventDefault()
      skip()
    } else if (key === 'r') {
      e.preventDefault()
      returnToSkipped()
    }
  }
  return createPortal(
    <dialog
      ref={dialog}
      className="dialog chp-dialog"
      aria-label={tr('评测挑战')}
      onCancel={(e) => {
        e.preventDefault()
        back()
      }}
      onKeyDown={keyDown}
    >
      <div className="chp-play">
        <header className="chp-header">
          <div className="chp-brand">
            <Trophy size={20} />
          </div>
          <div className="chp-name">
            <span>{tr('评测挑战')}</span>
            <h2 className="ellipsis" title={mission.title}>
              {mission.title}
            </h2>
          </div>
          <span className="chp-score" title={tr(scoreRule)}>
            <Sparkles size={16} />
            <b>{mission.points}</b> {tr('积分')}
          </span>
          {current && !changed && !quitting && (
            <button
              className="icon-btn chp-keys"
              aria-label={tr('答题快捷键')}
              title={tr('答题快捷键') + ' (?)'}
              aria-expanded={showKeys}
              type="button"
              onClick={() => {
                toggleKeys(!showKeys)
                if (body.current) body.current.scrollTop = 0
              }}
            >
              <Keyboard size={17} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label={tr('退出挑战')}
            disabled={busy}
            onClick={close}
          >
            <X size={19} />
          </button>
        </header>
        {validOwner && (
          <div className="chp-progress">
            <span>
              {tr('答题进度')}{' '}
              <b>
                {mission.done} / {mission.mine}
              </b>
            </span>
            <progress aria-label={tr('答题进度')} value={mission.done} max={mission.mine || 1} />
            {!!batch && !complete && (
              <span role="status" className={'chp-streak' + (milestone ? ' earned' : '')} key={batch}>
                {milestone ? <Trophy size={14} /> : <BadgeCheck size={14} />}
                {tr('连续标注')} {batch}
              </span>
            )}
          </div>
        )}
        <div className="chp-body" ref={body}>
          {complete ? (
            <Summary mission={mission} userId={userId} batch={batch} />
          ) : changed ? (
            <div className="chp-closed" role="alert">
              <CircleAlert size={26} />
              <h3>{tr(stopped ? (mission.closed ? '挑战已结束' : '无法继续答题') : '当前题目已更新')}</h3>
              <p>
                {tr(
                  failure?.message ||
                    (stopped ? '请返回详情核对当前挑战。' : '请刷新题目后再继续，避免提交到其他轮次。'),
                )}
              </p>
            </div>
          ) : (
            current && (
              <>
                {showKeys && !quitting && <KeyGuide />}
                <div className="chp-meta">
                  <span aria-live="polite" aria-atomic="true">
                    <b>
                      {tr('题目')} {String(number).padStart(2, '0')}
                    </b>{' '}
                    · {tr('轮次')} {current.ordinal}
                  </span>
                  {skipped.includes(current.id) && <span className="tag">{tr('上次跳过')}</span>}
                  {!editing && revisit && (
                    <button
                      type="button"
                      aria-keyshortcuts="R"
                      disabled={busy}
                      aria-label={tr('回看跳题')}
                      onClick={(e) => {
                        if (e.detail < 2) returnToSkipped()
                      }}
                    >
                      <Undo2 size={14} />
                      {tr('回看跳题')}
                      <kbd>R</kbd>
                    </button>
                  )}
                  {!editing && (
                    <button
                      type="button"
                      aria-label={tr('跳过')}
                      aria-keyshortcuts="S"
                      title={tr(canSkip ? '稍后再判，不提交本题' : '只剩最后一题')}
                      disabled={busy || !canSkip}
                      onClick={(e) => {
                        if (e.detail < 2) skip()
                      }}
                    >
                      <SkipForward size={14} />
                      {tr('跳过')}
                      <kbd>S</kbd>
                    </button>
                  )}
                </div>
                <Conversation key={current.id} item={current} sessions={sessions} />
              </>
            )
          )}
        </div>
        <footer className="chp-footer" aria-busy={busy}>
          {complete ? (
            <div className="chp-finish">
              <button className={onNext ? 'btn' : 'btn primary'} onClick={onClose}>
                {tr('查看结果')}
                {!onNext && <ArrowRight size={15} />}
              </button>
              {onNext && (
                <button
                  className="btn primary"
                  type="button"
                  aria-label={tr('下一组')}
                  onClick={(e) => {
                    if (e.detail < 2) onNext()
                  }}
                >
                  {tr('下一组')}
                  <ArrowRight size={15} />
                </button>
              )}
            </div>
          ) : changed ? (
            <div className="chp-actions">
              <button className="btn" onClick={onClose} disabled={busy}>
                {tr('返回挑战详情')}
              </button>
              {!stopped && (
                <button className="btn primary" onClick={() => void send()} disabled={busy}>
                  <RefreshCw size={14} className={busy ? 'spin' : ''} />
                  {tr('刷新题目')}
                </button>
              )}
            </div>
          ) : quitting ? (
            <div className="chp-leave">
              <p>{tr('有未提交的修改，确定退出挑战？')}</p>
              <div className="chp-actions">
                <button className="btn" onClick={() => quit(false)}>
                  {tr('继续答题')}
                </button>
                <button className="btn danger" onClick={onClose}>
                  {tr('确认退出')}
                </button>
              </div>
            </div>
          ) : (
            <>
              {failure && (
                <div className="chp-error" role="alert">
                  <CircleAlert size={15} />
                  <span>{tr(failure.message)}</span>
                  {!editing && failure.judgment && (
                    <button
                      className="btn sm"
                      type="button"
                      onClick={() => void send(failure.judgment, failure.activeMs)}
                    >
                      {tr('重试提交')}
                    </button>
                  )}
                </div>
              )}
              {editing ? (
                <form
                  className="chp-report"
                  onSubmit={(e) => {
                    e.preventDefault()
                    confirm()
                  }}
                >
                  <fieldset disabled={busy}>
                    <legend>
                      {tr('问题原因')}
                      <span className="chp-quick" aria-live="polite">
                        {tr(fast ? '按 1–4 直接提交，点选可补充说明' : '按 1–4 切换原因，确认后提交')}
                      </span>
                    </legend>
                    <div className="chp-reasons">
                      {issues.map((issue, n) => (
                        <button
                          key={issue}
                          type="button"
                          aria-keyshortcuts={String(n + 1)}
                          aria-label={tr(issueOptions[issue])}
                          aria-pressed={draft.issue === issue}
                          onClick={() => {
                            write({ ...draft, issue })
                            warn(undefined)
                          }}
                        >
                          <kbd aria-hidden="true">{n + 1}</kbd>
                          {tr(issueOptions[issue])}
                        </button>
                      ))}
                    </div>
                    <label className="chp-note">
                      <span>
                        {tr('补充说明')} <small>{tr('选填')}</small>
                      </span>
                      <textarea
                        rows={2}
                        maxLength={300}
                        aria-label={tr('补充说明')}
                        placeholder={tr('哪里有问题？可以写下期望的回复。')}
                        value={draft.note}
                        onChange={(e) => {
                          write({ ...draft, note: e.target.value })
                          warn(undefined)
                        }}
                      />
                    </label>
                  </fieldset>
                  <div className="chp-actions">
                    <button type="button" className="btn" disabled={busy} onClick={back}>
                      <Undo2 size={15} />
                      {tr('返回判断')}
                    </button>
                    <button
                      type="submit"
                      className="btn primary"
                      disabled={busy || !draft.issue}
                      aria-label={tr('提交并继续')}
                      aria-keyshortcuts="Control+Enter Meta+Enter"
                    >
                      {busy ? <LoaderCircle size={15} className="spin" /> : <Flag size={15} />}
                      {tr('提交并继续')}
                      <kbd>{shortcut} ↵</kbd>
                    </button>
                  </div>
                </form>
              ) : (
                <>
                  <div className="chp-feedback" role="status">
                    {busy ? (
                      <>
                        <LoaderCircle className="spin" size={15} />
                        {tr('正在提交…')}
                      </>
                    ) : feedback?.kind === 'answered' ? (
                      <>
                        <BadgeCheck size={15} />
                        {tr('上一题已提交')} ·{' '}
                        {tr(
                          feedback.issue
                            ? issueOptions[feedback.issue]
                            : choices.find((c) => c.verdict === feedback.verdict)!.label,
                        )}
                        {feedback.points > 0 && (
                          <b>
                            +{feedback.points} {tr('积分')}
                          </b>
                        )}
                      </>
                    ) : feedback?.kind === 'skipped' ? (
                      tr('已跳过，稍后将重新出现。')
                    ) : feedback?.kind === 'returned' ? (
                      tr('已回到先前跳过的题目。')
                    ) : feedback?.kind === 'refreshed' ? (
                      tr('题目已刷新')
                    ) : (
                      tr(scoreRule)
                    )}
                  </div>
                  <div className="chp-choices">
                    {choices.map(({ key, verdict, label, Icon }) => (
                      <button
                        key={verdict}
                        type="button"
                        aria-keyshortcuts={key}
                        aria-label={tr(label)}
                        data-verdict={verdict}
                        disabled={busy}
                        onClick={(e) => {
                          if (e.detail < 2) choose(verdict)
                        }}
                      >
                        <Icon size={19} />
                        <span>{tr(label)}</span>
                        <kbd>{key}</kbd>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </footer>
      </div>
    </dialog>,
    document.body,
  )
}
