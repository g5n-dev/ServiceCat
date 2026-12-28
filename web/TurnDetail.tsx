import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Flag,
  Link2,
  Undo2,
  X,
} from 'lucide-react'
import { turnStatus, problemTurn, type Turn } from '../turns'
import type { TurnReview } from '../shared'
import type { BadCase } from '../badcases'
import { useT } from './i18n'
import { api, format, ChannelIcon, channels, type PageProps } from './ui'
import { useVisitState, pageLink } from './navigation'
import { jump, unreviewed } from './turnView'
import { TurnFeedback, canSubmit, newFeedback } from './TurnFeedback'
import { TurnDialogue } from './TurnDialogue'
import { TurnEvidence } from './TurnEvidence'
import './turn-detail.css'

type Props = { turn: Turn; related: Turn[]; queue?: Turn[]; close: () => void } & Pick<
  PageProps,
  'state' | 'go'
>
type FeedbackAction = 'pass' | 'undo' | 'collect' | 'retest'
const generating = (t: Turn) =>
  t.session.pendingReply?.turnId === t.input.id || t.responses.some((m) => m.streaming)
type Location = { conversation: number; details: number; body: number; anchor?: string }
const confirmShortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ ↵' : 'Ctrl ↵'

export function TurnDetail(props: Props) {
  const { turn, close } = props
  const tr = useT()
  const ref = useRef<HTMLDialogElement>(null)
  const [notice, setNotice] = useState<{ text: string; previous?: Turn }>()
  const [busy, lock] = useState(false)
  const [editing, edit] = useState(false)
  const [manual, copy] = useState('')
  const [error, fail] = useState('')
  const [recent, setRecent] = useState<{
    id: string
    source: Turn['session']
    oldCase?: BadCase
    review?: TurnReview
    issue?: BadCase
  }>()
  const t =
    recent?.id === turn.input.id && recent.source === turn.session && recent.oldCase === turn.issue
      ? { ...turn, review: recent.review, issue: recent.issue }
      : turn
  const active = useRef(false)
  useLayoutEffect(() => {
    if (t.issue) edit(false)
  }, [t.issue])
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    active.current = true
    return () => {
      active.current = false
      dialog.close()
    }
  }, [])
  // Switching turns replaces the focused row and may disable the navigation
  // button at either end. Keep subsequent arrow keys inside this dialog.
  useLayoutEffect(() => {
    const dialog = ref.current!
    const target = document.activeElement
    if (!dialog.contains(target) || target?.matches(':disabled') || target?.closest('[inert]'))
      dialog.focus({ preventScroll: true })
  }, [t.input.id, editing, manual, busy])
  function dismiss() {
    if (manual) copy('')
    else if (editing) {
      edit(false)
      fail('')
    } else close()
  }
  function reset() {
    setNotice(undefined)
    edit(false)
    fail('')
    copy('')
  }
  const title = tr('轮次') + ' ' + t.ordinal
  const status = turnStatus(t)
  // A fork carries a read-only prefix. It remains available via intent
  // evidence but is never a review target or a shortcut destination.
  const before = props.related[t.ordinal - 2]
  const prev = before?.input.inherited ? undefined : before
  const next = props.related[t.ordinal]
  const queue = props.queue ?? props.related
  const index = queue.findIndex((o) => o.input.id === t.input.id)
  const ready = (o: Turn) =>
    unreviewed(o) &&
    !generating(o) &&
    !(recent?.id === o.input.id && recent.source === o.session && (recent.review || recent.issue))
  const remaining = queue.filter(ready).length
  const following = [...queue.slice(index + 1), ...queue.slice(0, Math.max(0, index))].find(ready)
  function move(to?: Turn) {
    if (to && !busy) {
      reset()
      jump(to)
    }
  }
  async function save(action: FeedbackAction, draft?: ReturnType<typeof newFeedback>) {
    if (busy || t.input.inherited) return
    const { id: sessionId } = t.session
    const messageId = t.input.id
    const href = location.href
    lock(true)
    fail('')
    setNotice(undefined)
    try {
      let issue: BadCase | undefined, review: TurnReview | undefined
      const timeout = AbortSignal.timeout(15000)
      if (action === 'collect' && draft) {
        const { text, ...fields } = draft
        issue = await api(
          '/badcases',
          {
            ...fields,
            sessionId,
            messageId,
            text: t.input.text.trim() ? undefined : text.trim(),
            status: 'open',
            owner: '',
            notes: '',
          },
          'POST',
          timeout,
        )
      } else if (action === 'retest' && t.issue) {
        issue = await api(
          '/badcases/' + t.issue.id + '/retest',
          { updatedAt: t.issue.updatedAt },
          'POST',
          timeout,
        )
      } else {
        const result = await api<{ review: TurnReview | null }>(
          '/quality/review',
          { sessionId, messageId, action, expectedAt: t.review?.at ?? null },
          'POST',
          timeout,
        )
        review = result.review ?? undefined
      }
      if (!active.current || href !== location.href) return
      setRecent({ id: messageId, source: t.session, oldCase: t.issue, issue, review })
      edit(false)
      const advance = action === 'pass' || action === 'collect'
      const text =
        action === 'collect'
          ? '已收录 Badcase'
          : action === 'pass'
            ? '复核通过'
            : action === 'undo'
              ? '已撤销通过'
              : issue?.passed
                ? '复测通过'
                : '复测失败'
      setNotice({ text, previous: advance && following ? t : undefined })
      if (advance && following) jump(following)
    } catch (e) {
      if (active.current && href === location.href) fail(e instanceof Error ? e.message : '保存失败')
    } finally {
      if (active.current) lock(false)
    }
  }
  async function copyLink() {
    const url = pageLink()
    try {
      await navigator.clipboard.writeText(url)
      if (pageLink() === url) setNotice({ text: '页面链接已复制' })
    } catch {
      if (pageLink() === url) copy(url)
    }
  }
  return createPortal(
    <dialog
      ref={ref}
      className="dialog td-shell"
      aria-label={title + ' · ' + tr(status)}
      onCancel={(e) => {
        e.preventDefault()
        dismiss()
      }}
      onClick={(e) => {
        if (e.target === ref.current) dismiss()
      }}
      onKeyDown={(e) => {
        // A child dialog in a portal owns its shortcuts while it is open.
        if (e.target instanceof Element && e.target.closest('dialog') !== e.currentTarget) return
        if (e.nativeEvent.isComposing || e.repeat || e.altKey || e.shiftKey || busy || manual) return
        const trigger = (key: string) => {
          const btn = e.currentTarget.querySelector<HTMLButtonElement>(
            '.td-buttons button[aria-keyshortcuts~="' + key + '"]:enabled',
          )
          if (btn) {
            e.preventDefault()
            btn.click()
          }
        }
        if (e.ctrlKey || e.metaKey) {
          if (e.key === 'Enter') trigger('Control+Enter')
          return
        }
        if (
          editing ||
          (e.target instanceof Element && e.target.closest('textarea,select,input,[contenteditable]'))
        )
          return
        if (['f', 's'].includes(e.key.toLowerCase())) trigger(e.key.toUpperCase())
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault()
          move(e.key === 'ArrowLeft' ? prev : next)
        }
      }}
    >
      <div className="tm-detail">
        <header className="td-bar">
          <div className="td-title">
            <div>
              <h2>{title}</h2>
              <span
                className={
                  'tag ' +
                  (['待核实', '部分完成', '待审批', '待补充'].includes(status)
                    ? 'orange'
                    : problemTurn(t)
                      ? 'red'
                      : 'green')
                }
              >
                {tr(status)}
              </span>
              {t.session.demo && <span className="tag">{tr('示例')}</span>}
            </div>
            <small>
              <ChannelIcon channel={t.session.channel} />
              {tr(channels[t.session.channel])}
              <span>·</span>
              <time>{format(t.input.createdAt)}</time>
            </small>
          </div>
          <div className="td-nav">
            <button
              className="btn sm"
              disabled={!prev || editing || busy}
              onClick={() => move(prev)}
              title={tr('上一轮') + ' ←'}
              aria-label={tr('上一轮')}
            >
              <ChevronLeft size={15} />
              <span>{tr('上一轮')}</span>
            </button>
            <button
              className="btn sm"
              disabled={!next || editing || busy}
              onClick={() => move(next)}
              title={tr('下一轮') + ' →'}
              aria-label={tr('下一轮')}
            >
              <span>{tr('下一轮')}</span>
              <ChevronRight size={15} />
            </button>
            <button
              className="icon-btn"
              title={tr('复制轮次链接')}
              aria-label={tr('复制轮次链接')}
              onClick={copyLink}
            >
              <Link2 size={17} />
            </button>
            <button className="icon-btn" onClick={dismiss} aria-label={tr('关闭')}>
              <X size={20} />
            </button>
          </div>
        </header>
        {manual && (
          <input
            aria-label={tr('复制轮次链接')}
            readOnly
            value={manual}
            autoFocus
            onFocus={(e) => e.target.select()}
          />
        )}
        <ReviewBody
          key={t.input.id}
          {...props}
          turn={t}
          editing={editing && !t.issue}
          busy={busy}
          error={error}
          notice={notice}
          move={move}
          edit={(value) => {
            fail('')
            setNotice(undefined)
            edit(value)
          }}
          save={save}
          remaining={remaining}
          following={following}
        />
      </div>
    </dialog>,
    document.body,
  )
}

function ReviewBody({
  turn: t,
  related,
  go,
  state,
  editing,
  edit,
  busy,
  error,
  notice,
  save,
  remaining,
  following,
  move,
  queue,
}: Props & {
  busy: boolean
  error: string
  editing: boolean
  edit: (b: boolean) => void
  remaining: number
  following?: Turn
  move: (target?: Turn) => void
  notice?: { text: string; previous?: Turn }
  save: (action: FeedbackAction, d?: ReturnType<typeof newFeedback>) => void
}) {
  const tr = useT()
  const [draft, update] = useVisitState('turn.draft.' + t.input.id, () => newFeedback(t))
  const voice = useRef<HTMLDivElement>(null),
    evidence = useRef<HTMLDivElement>(null),
    body = useRef<HTMLDivElement>(null)
  const [position] = useVisitState<Location>('turn.position.' + t.input.id, () => ({
    conversation: 0,
    details: 0,
    body: 0,
  }))
  function mark() {
    go('quality', t.issue?.id || 'm:' + t.session.id + ':' + t.input.id, 'cases')
  }
  useLayoutEffect(() => {
    const a = voice.current!,
      b = evidence.current!,
      c = body.current!
    // An ancestor's native dialog opens after child layout effects. Wait for
    // layout before restoring its inner scrollers and the exact trigger.
    const frame = requestAnimationFrame(() => {
      if (editing) {
        b.scrollTop = 0
        if (matchMedia('(max-width: 820px)').matches) c.scrollTop = b.offsetTop
        else b.querySelector('textarea')?.focus({ preventScroll: true })
      } else {
        a.scrollTop = position.conversation
        b.scrollTop = position.details
        c.scrollTop = position.body
        const anchor = position.anchor
        if (anchor) {
          const target = Array.from(c.querySelectorAll<HTMLElement>('[data-anchor]')).find(
            (el) => el.dataset.anchor === anchor,
          )
          target?.focus({ preventScroll: true })
          position.anchor = undefined
        }
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [position, editing])
  // Once the parent closes the native dialog its scrollers read as zero.
  // Record while visible, including clicks before a pending scroll event.
  function rememberPosition() {
    if (editing || !body.current?.getClientRects().length) return
    position.conversation = voice.current!.scrollTop
    position.details = evidence.current!.scrollTop
    position.body = body.current.scrollTop
  }
  return (
    <>
      <div
        className="td-body"
        ref={body}
        aria-busy={busy}
        inert={busy}
        onScrollCapture={rememberPosition}
        onClickCapture={(e) => {
          rememberPosition()
          if (e.target instanceof Element)
            position.anchor = e.target.closest<HTMLElement>('[data-anchor]')?.dataset.anchor
        }}
      >
        <div className="td-dialogue" ref={voice}>
          <TurnDialogue
            turn={t}
            state={state}
            go={go}
            mark={mark}
            editing={editing}
            busy={busy}
            retest={() => save('retest')}
          />
        </div>
        <div className="td-evidence" ref={evidence}>
          {editing ? (
            <TurnFeedback state={state} turn={t} draft={draft} patch={(v) => update({ ...draft, ...v })} />
          ) : (
            <TurnEvidence move={move} turn={t} related={related} go={go} state={state} />
          )}
        </div>
      </div>
      {t.input.inherited ? (
        <footer className="td-foot">
          <span className="tag">{tr('继承记录')}</span>
        </footer>
      ) : (
        <footer className="td-foot">
          {error && (
            <p role="alert" className="danger">
              {tr(error)}
            </p>
          )}
          <div className="td-review-label" role="status">
            <ClipboardCheck size={17} />
            {notice?.previous || notice?.text === '页面链接已复制' ? (
              <>
                <b>
                  {tr(
                    notice.previous
                      ? notice.text === '复核通过'
                        ? '上一条已通过'
                        : '上一条已收录'
                      : notice.text,
                  )}
                </b>
                {notice.previous && (
                  <button className="tm-related" onClick={() => move(notice.previous)}>
                    {tr('回看上一条')}
                  </button>
                )}
              </>
            ) : t.issue ? (
              <b>{tr('已收录 Badcase')}</b>
            ) : t.review ? (
              <>
                <b>{tr('复核通过')}</b>
                <small>
                  {t.review.by} · {format(t.review.at)}
                </small>
              </>
            ) : (
              <>
                <b>{tr('人工复核')}</b>
                {t.jobs.some((j) => j.status === 'waiting_approval') && <small>{tr('不影响业务审批')}</small>}
              </>
            )}
            {(!t.review || notice?.previous) && (
              <small>
                {tr(queue ? '当前筛选' : '本会话')} · {tr('待复核')} {remaining}
              </small>
            )}
          </div>
          <div className="td-buttons">
            {editing ? (
              <>
                <button className="btn" disabled={busy} onClick={() => edit(false)}>
                  {tr('返回详情')}
                </button>
                <button
                  className="btn primary"
                  aria-keyshortcuts="Control+Enter Meta+Enter"
                  disabled={busy || !canSubmit(t, draft, state)}
                  onClick={() => save('collect', draft)}
                >
                  <Flag size={15} />
                  {tr('收录并继续')}
                  <kbd aria-hidden="true">{confirmShortcut}</kbd>
                </button>
              </>
            ) : (
              <>
                {!t.issue && !t.review && following && (
                  <button
                    className="td-skip"
                    aria-keyshortcuts="S"
                    disabled={busy}
                    onClick={() => move(following)}
                  >
                    {tr('跳过')}
                    <kbd aria-hidden="true">S</kbd>
                  </button>
                )}
                {t.issue ? (
                  <button className="btn" onClick={mark} disabled={busy}>
                    <Flag size={14} />
                    {tr('查看 Badcase')}
                  </button>
                ) : (
                  <button className="btn" aria-keyshortcuts="F" disabled={busy} onClick={() => edit(true)}>
                    <Flag size={14} />
                    {tr('标记问题')}
                    <kbd aria-hidden="true">F</kbd>
                  </button>
                )}
                {t.review && !t.issue && (
                  <button className="btn" disabled={busy} onClick={() => save('undo')}>
                    <Undo2 size={14} />
                    {tr('撤销通过')}
                  </button>
                )}
                {unreviewed(t) ? (
                  <button
                    className="btn primary"
                    aria-keyshortcuts="Control+Enter Meta+Enter"
                    disabled={busy || generating(t)}
                    onClick={(e) => {
                      if (e.detail < 2) save('pass')
                    }}
                    title={tr('只记录本轮复核结果，不会批准业务任务。')}
                  >
                    <Check size={16} />
                    {tr('通过并继续')}
                    <kbd aria-hidden="true">{confirmShortcut}</kbd>
                  </button>
                ) : (
                  following && (
                    <button className="btn primary" disabled={busy} onClick={() => move(following)}>
                      {tr('继续复核')}
                      <ArrowRight size={15} />
                    </button>
                  )
                )}
              </>
            )}
          </div>
        </footer>
      )}
    </>
  )
}
