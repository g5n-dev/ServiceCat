import { ButtonGroup } from './ButtonGroup'
import { IdentifierText } from './IdentifierText'
import { QuickReplies } from './QuickReplies'
import { sendOnEnter } from './messageKeys'
import { receiptTitles } from './OrderFlowOutcome'
import { CatMark } from './CatMark'
import { lazy, Suspense } from 'react'
import { Trophy } from 'lucide-react'
import { useChallengeHub } from './challengeHub'
import { navigateHash } from './navigation'
import { postWithDeadline } from './delivery'
import { streamingText } from './streamingDrafts'
import { ReplyWait, StreamingText } from './streamingTokens'
import { useT } from './i18n'
import { PreferenceButton, usePreferences } from './Preferences'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  AudioLines,
  CircleAlert,
  ClipboardList,
  Eye,
  EyeOff,
  Headphones,
  Inbox,
  KeyRound,
  LoaderCircle,
  LogOut,
  MessageCircle,
  Mic,
  Pause,
  Play,
  Search,
  Send,
  Square,
  UserRound,
  UserRoundCheck,
} from 'lucide-react'
import type { User } from '../workspaceContracts'
import type { Session, Task } from '../shared'
import type { Identity } from './workspaceIdentity'
import { tenantPrefix, api, Avatar, ChannelIcon, channels, Empty, format, Modal, stamp, Status } from './ui'
import { ResultCard } from './ResultCard'
import { AttachmentDraft, AttachmentPicker, MessageAttachments, encodeFiles } from './Attachments'
import './access.css'
import './live-tail.css'
import { DeskMonitor, deskQueues } from './DeskMonitor'
import { phoneStatus, phoneSummary, waitingForCall } from './phoneView'

function Wordmark() {
  return (
    <div className="sc-wordmark">
      <CatMark motion size={36} />
      ServiceCat
    </div>
  )
}

// The signal field is drawn once per size change. It has no animation loop and
// makes no requests while the sign-in form is idle.
function SignalField() {
  const { skin } = usePreferences()

  const surface = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = surface.current!
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const signal = getComputedStyle(canvas).getPropertyValue('--glow').trim()
    function draw() {
      const { width: w, height: h } = canvas.getBoundingClientRect()
      if (!w || !h || !ctx) return
      const density = Math.min(devicePixelRatio, 2)
      canvas.width = Math.round(w * density)
      canvas.height = Math.round(h * density)
      ctx.scale(density, density)
      ctx.fillStyle = signal
      for (let layer = 0; layer < 42; layer++) {
        const k = layer / 41
        const depth = Math.sin(Math.PI * k)
        for (let i = -1; i < w / 4 + 1; i++) {
          const x = i * 4,
            u = x / w
          const y =
            h *
            (0.52 +
              0.135 * Math.sin(6.8 * u + 1.5 * k) +
              0.048 * Math.sin(12 * u - 2 * k) +
              (k - 0.5) * (0.07 + 0.18 * Math.cos(8 * u)))
          const light = depth * (0.5 + 0.5 * Math.cos(8 * u + 3 * k))
          ctx.globalAlpha = 0.16 + 0.7 * light
          ctx.beginPath()
          ctx.arc(x, y, 0.56 + 0.6 * light, 0, 2 * Math.PI)
          ctx.fill()
        }
      }
    }
    const observer = new ResizeObserver(draw)
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [skin])
  return <canvas ref={surface} aria-hidden="true" />
}

export function Login({ customer, onLogin }: { customer: boolean; onLogin: (user: User) => void }) {
  const tr = useT()
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [shown, reveal] = useState(false)
  const [pending, wait] = useState('')
  const [error, warn] = useState('')
  async function signIn(guest = false) {
    if (pending) return
    warn('')
    wait(guest ? 'guest' : 'login')
    try {
      const { user } = await api<{ user: User }>(
        guest ? '/auth/guest' : '/auth/login',
        guest ? {} : { name: name.trim(), password },
      )
      onLogin(user)
    } catch (err) {
      warn(err instanceof Error ? err.message : tr('登录失败，请稍后重试'))
    } finally {
      wait('')
    }
  }
  return (
    <main className="sc-access">
      <div className="login-preferences">
        <PreferenceButton />
      </div>
      <section className="sc-cover">
        <Wordmark />
        <div className="sc-art" aria-hidden="true">
          <SignalField />
          <div className="sc-orbit">
            <i />
            <i />
            <i />
            <span className="sc-core">
              <CatMark motion="greet" size={85} />
            </span>
            <span className="sc-orbit-item">
              <Mic size={21} />
            </span>
            <span className="sc-orbit-item">
              <Headphones size={22} />
            </span>
            <span className="sc-orbit-item">
              <MessageCircle size={21} />
            </span>
            <span className="sc-orbit-item">
              <AudioLines size={21} />
            </span>
          </div>
        </div>
        <div className="sc-motto">
          <strong>{customer ? tr('你好，我是客服喵。') : tr('听懂意图，完成服务。')}</strong>
          <p>
            {customer ? tr('选择文字或语音，说说你需要的帮助。') : 'Understand intent. Deliver outcomes.'}
          </p>
        </div>
      </section>
      <section className="sc-entry">
        <Wordmark />
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void signIn()
          }}
        >
          <div>
            {tenantPrefix && (
              <div className="tag green" style={{ marginBottom: 8 }}>
                {tr('企业 ·')} {tenantPrefix.slice(3)}
              </div>
            )}
            <h1>{customer ? tr('登录在线客服') : tr('登录工作空间')}</h1>
            <p>
              {customer
                ? tr('登录后可继续之前的咨询，也可以直接以访客身份开始。')
                : tr('请使用员工账户登录 ServiceCat。')}
            </p>
          </div>
          <div className="field">
            <label htmlFor="signin-name">{tr('账户名')}</label>
            <div className="sc-auth-input">
              <UserRound size={17} />
              <input
                id="signin-name"
                name="username"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={tr('请输入账户名')}
                maxLength={64}
                value={name}
                onChange={(e) => {
                  setName(e.target.value)
                  warn('')
                }}
                required
              />
            </div>
          </div>
          <div className="field">
            <label htmlFor="signin-pass">{tr('密码')}</label>
            <div className="sc-auth-input">
              <KeyRound size={17} />
              <input
                id="signin-pass"
                name="password"
                autoComplete="current-password"
                type={shown ? 'text' : 'password'}
                placeholder={tr('请输入密码')}
                maxLength={128}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value)
                  warn('')
                }}
                required
              />
              <button
                type="button"
                aria-label={shown ? tr('隐藏密码') : tr('显示密码')}
                onClick={() => reveal(!shown)}
                className="icon-btn"
              >
                {shown ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </div>
          </div>
          {error && (
            <div role="alert" className="sc-alert">
              <CircleAlert size={15} />
              {error}
            </div>
          )}
          <button className="btn primary" aria-busy={pending === 'login'} disabled={!!pending} type="submit">
            {tr('登录')}
            {pending === 'login' ? <LoaderCircle className="spin" size={17} /> : <ArrowRight size={17} />}
          </button>
          {customer ? (
            <>
              <div className="sc-choice">{tr('或')}</div>
              <button
                type="button"
                className="btn"
                aria-busy={pending === 'guest'}
                disabled={!!pending}
                onClick={() => signIn(true)}
              >
                {pending === 'guest' ? (
                  <LoaderCircle className="spin" size={17} />
                ) : (
                  <MessageCircle size={16} />
                )}
                {tr('以访客身份咨询')}
              </button>
            </>
          ) : (
            <p className="sc-signin-help">{tr('需要开通账户或重置密码？请联系工作空间管理员。')}</p>
          )}
        </form>
      </section>
    </main>
  )
}

const taskNames: Record<string, string> = {
  'order.query': '订单查询',
  'order.address': '修改地址',
  'order.cancel': '取消订单',
  'order.refund': '申请退款',
  'logistics.query': '物流查询',
  'knowledge.query': '知识咨询',
  'human.transfer': '转接人工',
}
const quickReplies = [
  '您好，我来为您处理。',
  '请提供需要查询的订单号。',
  '请稍等，我正在核实。',
  '感谢您的耐心等待。',
]
const filters = [
  ['open', '接待中'],
  ['human', '人工'],
  ['paused', '暂停'],
  ['ended', '已结束'],
]
function summary(session: Session, tr: ReturnType<typeof useT>) {
  const m = session.messages.at(-1)
  if (!m && session.phone) return phoneStatus(session, tr)
  return streamingText(m) || (m?.attachments?.length ? tr('[附件]') : tr('暂时没有消息'))
}
function SandboxTag() {
  const tr = useT()
  return (
    <>
      <span className="tag orange">{tr('沙盒')}</span>{' '}
    </>
  )
}
function DeskTasks({ jobs }: { jobs: Task[] }) {
  const tr = useT()
  return (
    <>
      <h3>
        <ClipboardList size={17} />
        {tr('关联任务')} <small>{jobs.length}</small>
      </h3>
      {jobs.map((t) => (
        <div className="sc-job" key={t.id}>
          <div>
            <strong className="ellipsis">
              {t.sandbox && <SandboxTag />}
              {tr(taskNames[t.capabilityId] || '') || t.capabilityId || tr('业务任务')}
            </strong>
            <time>{format(t.updatedAt)}</time>
          </div>
          <Status value={t.status} />
        </div>
      ))}
      {!jobs.length && <p className="muted">{tr('该会话暂无业务任务。')}</p>}
    </>
  )
}

type DeskAction = 'messages' | 'takeover' | 'pause' | 'resume' | 'end'
type ReadingPosition = { top: number; start: number; limit: number }
type TicketState = {
  text: string
  files: File[]
  clientMessageId?: string
  busy?: DeskAction
  error?: string
}
const blankTicket: TicketState = { text: '', files: [] }
type TicketProps = {
  session: Session
  online: boolean
  positions: Map<string, ReadingPosition>
  jobs: Task[]
  back: () => void
  data: TicketState
  write: (v: string) => void
  attach: (files: File[]) => void
  perform: (kind: DeskAction) => Promise<boolean>
}
function Ticket({ session: s, online, positions, jobs, back, data, write, attach, perform }: TicketProps) {
  const tr = useT()
  const { text: draft, files, busy } = data
  const [readError, warn] = useState('')
  const error = data.error || readError
  const [ending, ask] = useState(false)
  const [details, show] = useState(false)
  const [saved] = useState(() => positions.get(s.id))
  const [limit, more] = useState(saved?.limit ?? 80)
  // History is append-only. While reading, keep the first rendered message
  // fixed so an incoming turn cannot evict it or shift the current viewport.
  const [pinnedStart, pinStart] = useState<number | null>(saved?.start ?? null)
  const start = pinnedStart ?? Math.max(0, s.messages.length - limit)
  const input = useRef<HTMLTextAreaElement>(null)
  const area = useRef<HTMLDivElement>(null)
  const human = s.status === 'human'
  const paused = s.status === 'paused'
  const ended = s.status === 'ended'
  const waiting = waitingForCall(s)
  const last = s.messages.at(-1)
  useEffect(() => {
    warn('')
    if (!online || !s.unread) return
    let current = true
    void postWithDeadline('/sessions/' + s.id + '/read', {}).catch((e) => {
      if (current) warn(e.message)
    })
    return () => {
      current = false
    }
  }, [s.id, s.unread, online])
  useLayoutEffect(() => {
    if (area.current && saved) area.current.scrollTop = saved.top
  }, [saved])
  const echoed =
    busy === 'messages' &&
    !!data.clientMessageId &&
    last?.clientMessageId === data.clientMessageId &&
    last.role === 'operator'
  useLayoutEffect(() => {
    if (echoed) positions.delete(s.id)
  }, [s.id, echoed, positions])
  function follow() {
    const el = area.current
    if (el && !positions.has(s.id)) el.scrollTop = el.scrollHeight
  }
  useLayoutEffect(follow, [s.id, s.messages.length, last?.text, s.status, positions])
  useEffect(() => {
    // Selecting a conversation must not steal focus mid-search.
    if (human && !document.activeElement?.matches('input[type=search]')) input.current?.focus()
  }, [human])
  async function act(kind: DeskAction) {
    if (await perform(kind)) ask(false)
  }
  return (
    <>
      <section className="sc-ticket">
        <header>
          <button
            type="button"
            className="icon-btn sc-list-back"
            onClick={back}
            aria-label={tr('返回会话列表')}
          >
            <ArrowLeft size={19} />
          </button>
          <div className="sc-ticket-title">
            <div>
              <h2 className="ellipsis">{s.name}</h2>
              {s.sandbox && <SandboxTag />}
              {!waiting && <Status value={s.status} />}
            </div>
            <p>
              <ChannelIcon channel={s.channel} />
              {phoneSummary(s, tr)} · {s.id}
              {s.demo ? tr(' · 示例') : ''}
            </p>
          </div>
          {!ended && (
            <div className="sc-ticket-controls">
              {!waiting && !paused && (
                <button
                  className="btn sm"
                  aria-busy={busy === 'pause'}
                  disabled={!!busy}
                  onClick={() => act('pause')}
                >
                  <Pause size={14} />
                  {tr('暂停接待')}
                </button>
              )}
              {human && (
                <button
                  className="btn sm"
                  aria-busy={busy === 'resume'}
                  disabled={!!busy}
                  onClick={() => act('resume')}
                >
                  <Play size={14} />
                  {tr('恢复 AI')}
                </button>
              )}
              <button className="btn sm danger" disabled={!!busy} onClick={() => ask(true)}>
                <Square size={13} />
                {tr('结束会话')}
              </button>
            </div>
          )}
          <button className="icon-btn sc-jobs-toggle" aria-label={tr('关联任务')} onClick={() => show(true)}>
            <ClipboardList size={18} />
          </button>
        </header>
        <div
          className="sc-history"
          role="log"
          ref={area}
          onScroll={(e) => {
            const el = e.currentTarget
            const follow = el.scrollTop + el.clientHeight + 36 >= el.scrollHeight
            pinStart(follow ? null : start)
            positions.delete(s.id)
            if (!follow) {
              positions.set(s.id, { top: el.scrollTop, start, limit })
              if (positions.size > 60) positions.delete(positions.keys().next().value!)
            }
          }}
        >
          {start > 0 ? (
            <button
              className="sc-older"
              onClick={(e) => {
                const el = area.current
                const anchor = e.currentTarget.nextElementSibling
                const top = anchor?.getBoundingClientRect().top
                pinStart(Math.max(0, start - 80))
                more(limit + 80)
                requestAnimationFrame(() => {
                  if (el && anchor?.isConnected && top !== undefined)
                    el.scrollTop += anchor.getBoundingClientRect().top - top
                })
              }}
            >
              {tr('查看更早的消息')}
            </button>
          ) : (
            <time>
              {format(s.createdAt)} {tr(s.phone?.direction === 'outbound' ? '电话振铃' : '开始接待')}
            </time>
          )}
          {s.messages.slice(start).map((m) => {
            if (m.role === 'system' && !m.card)
              return (
                <p className="sc-system" key={m.id} data-outcome={m.outcome}>
                  {m.outcome && <strong>{tr(receiptTitles[m.outcome])}</strong>}
                  <IdentifierText text={m.text} />
                </p>
              )
            const inbound = m.role === 'user'
            return (
              <div key={m.id} className={'sc-line' + (inbound ? '' : ' outgoing-line')}>
                {m.role === 'operator' ? (
                  <span className="avatar sc-operator">
                    <Headphones size={17} />
                  </span>
                ) : (
                  <Avatar s={inbound ? s : undefined} size={33} />
                )}
                <div>
                  <p>
                    {inbound
                      ? s.name
                      : m.role === 'operator'
                        ? tr('人工客服')
                        : m.role === 'system'
                          ? tr('处理结果')
                          : tr('智能客服')}
                    <time>{stamp(m.createdAt)}</time>
                  </p>
                  {(m.text || m.streaming) && (
                    <div className="sc-bubble">
                      {m.streaming ? (
                        <StreamingText
                          message={m}
                          follow={follow}
                          fallback={<ReplyWait>{tr('正在回复…')}</ReplyWait>}
                        />
                      ) : (
                        <IdentifierText text={m.text} />
                      )}
                    </div>
                  )}
                  <MessageAttachments files={m.attachments} />
                  {m.card && <ResultCard card={m.card} />}
                </div>
              </div>
            )
          })}
          {!s.messages.length && (
            <Empty>{s.phone && (waiting || ended) ? phoneStatus(s, tr) : tr('等待客户输入')}</Empty>
          )}
        </div>
        {error && !ending && (
          <div className="sc-alert" role="alert">
            <CircleAlert size={14} />
            {error}
          </div>
        )}
        {human ? (
          <form
            className="sc-reply"
            onSubmit={(e) => {
              e.preventDefault()
              void act('messages')
            }}
          >
            <AttachmentDraft files={files} change={attach} disabled={!!busy} />
            <textarea
              value={draft}
              ref={input}
              rows={3}
              aria-label={tr('回复客户')}
              maxLength={12000}
              placeholder={tr('输入人工回复…')}
              readOnly={!!busy}
              onChange={(e) => write(e.target.value)}
              aria-keyshortcuts="Control+/ Meta+/"
              onKeyDown={(e) => sendOnEnter(e, () => void act('messages'))}
            />
            <div className="between">
              <div className="row">
                <AttachmentPicker files={files} change={attach} disabled={!!busy} />
                <QuickReplies input={input} lines={quickReplies} write={write} disabled={!!busy} />
              </div>
              <div className="row">
                <small>{tr('Enter 发送，Shift + Enter 换行')}</small>
                <button
                  className="btn primary"
                  type="submit"
                  aria-busy={busy === 'messages'}
                  disabled={(!draft.trim() && !files.length) || !!busy}
                >
                  {busy === 'messages' ? <LoaderCircle className="spin" size={15} /> : <Send size={15} />}
                  {tr('发送')}
                </button>
              </div>
            </div>
          </form>
        ) : (
          <div className="sc-handover">
            <span>
              {waiting
                ? phoneStatus(s, tr)
                : ended
                  ? tr('会话已结束')
                  : paused
                    ? tr('接待已暂停')
                    : tr('当前由智能客服接待')}
            </span>
            {paused && (
              <button
                className="btn"
                aria-busy={busy === 'resume'}
                disabled={!!busy}
                onClick={() => act('resume')}
              >
                <Play size={15} />
                {tr('恢复 AI')}
              </button>
            )}
            {!waiting && !ended && (
              <button
                className="btn primary"
                aria-busy={busy === 'takeover'}
                disabled={!!busy}
                onClick={() => act('takeover')}
              >
                <UserRoundCheck size={16} />
                {tr('人工接管')}
              </button>
            )}
          </div>
        )}
      </section>
      <aside className="sc-task-panel">
        <h3>
          <UserRound size={17} />
          {tr('会话信息')}
        </h3>
        <dl>
          {[
            [tr('客户'), s.name],
            [tr('渠道'), tr(channels[s.channel])],
            ...(s.phone ? [[tr('通话状态'), phoneSummary(s, tr)]] : []),
            [tr('接入时间'), format(s.createdAt)],
            [tr('消息数量'), s.messages.length],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <DeskTasks jobs={jobs} />
      </aside>
      {details && (
        <Modal title={tr('会话详情')} onClose={() => show(false)}>
          <div className="sc-task-dialog">
            <DeskTasks jobs={jobs} />
          </div>
        </Modal>
      )}
      {ending && !ended && (
        <Modal title={tr('结束会话')} onClose={() => !busy && ask(false)}>
          <div className="form">
            <p>
              {s.sandbox && <SandboxTag />}
              {tr('确认结束与')} {s.name} {tr('的会话？会话结束后将无法继续回复，已批准的任务仍会执行。')}
            </p>
            {error && (
              <p className="sc-alert" role="alert">
                {error}
              </p>
            )}
            <div className="foot">
              <button className="btn" disabled={!!busy} onClick={() => ask(false)}>
                {tr('取消')}
              </button>
              <button
                className="btn danger"
                aria-busy={busy === 'end'}
                disabled={!!busy}
                onClick={() => act('end')}
              >
                {tr('确认结束')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  )
}

const Challenges = lazy(() => import('./Challenges').then((x) => ({ default: x.Challenges })))
function agentChallenge() {
  const [page, query] = location.hash.slice(1).split('?')
  const sub = new URLSearchParams(query).get('tab')
  if (!/^quality(\/[a-f0-9-]+)?$/.test(page) || !(sub === 'challenges' || sub === 'annotations')) return
  return { id: page.split('/')[1], sub }
}
export function Desk({ state, user, logout, online }: Identity) {
  const tr = useT()
  const [challenge, showChallenge] = useState(agentChallenge)
  const { pending: reviews } = useChallengeHub()
  useEffect(() => {
    const changed = () => showChallenge(agentChallenge())
    window.addEventListener('hashchange', changed)
    return () => window.removeEventListener('hashchange', changed)
  }, [])
  const [filter, choose] = useState('open')
  const [id, select] = useState('')
  const [q, search] = useState('')
  // Requests must outlive a Ticket unmount when the agent opens another conversation.
  const [tickets, setTickets] = useState<Record<string, TicketState>>({})
  // Keep only viewport metadata across Ticket remounts. Never persist the
  // conversation or its draft outside the signed-in desk.
  const [positions] = useState(() => new Map<string, ReadingPosition>())
  const pending = useRef(new Set<string>())
  const shown = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    const requests = pending.current
    return () => requests.clear()
  }, [])
  function update(id: string, patch: Partial<TicketState>) {
    setTickets((old) => ({ ...old, [id]: { ...(old[id] || blankTicket), ...patch } }))
  }
  const [compact, setCompact] = useState(() => matchMedia('(max-width:760px)').matches)
  useEffect(() => {
    const query = matchMedia('(max-width:760px)')
    const resize = () => setCompact(query.matches)
    query.addEventListener('change', resize)
    return () => query.removeEventListener('change', resize)
  }, [])
  const sessions = useMemo(
    () => state.sessions.slice().sort((a, b) => b.updatedAt - a.updatedAt),
    [state.sessions],
  )
  const queues = useMemo(() => deskQueues(sessions), [sessions])
  const inbox = useRef<HTMLDivElement>(null)
  const visible =
    filter === 'waiting' || filter === 'staff' || filter === 'held'
      ? queues[filter]
      : sessions.filter((s) => (filter === 'open' ? s.status !== 'ended' : s.status === filter))
  const needle = q.trim().toLowerCase()
  const list = needle
    ? visible.filter((s) => [s.name, s.id, summary(s, tr)].join(' ').toLowerCase().includes(needle))
    : visible
  const current = sessions.find((s) => s.id === id) ?? list[0]
  const jobs = state.tasks.filter((t) => t.sessionId === current?.id)
  const [open, view] = useState(false)
  const currentId = current?.id
  useLayoutEffect(() => {
    shown.current = compact && !open ? undefined : currentId
    // The newest conversation can change on each incoming message.
    // Pin the one being viewed until the agent explicitly navigates away.
    if (!id && shown.current) select(shown.current)
  }, [compact, open, currentId, id])
  const data = (currentId && tickets[currentId]) || blankTicket
  function edit(patch: Partial<Pick<TicketState, 'text' | 'files'>>) {
    if (!currentId || pending.current.has(currentId)) return
    update(currentId, { ...patch, clientMessageId: crypto.randomUUID(), error: '' })
  }
  async function perform(kind: DeskAction) {
    if (!current || pending.current.has(current.id)) return false
    const { id, status } = current
    if (kind === 'messages' && (status !== 'human' || (!data.text.trim() && !data.files.length))) return false
    pending.current.add(id)
    const reading = positions.get(id)
    update(id, { busy: kind, error: '' })
    try {
      const attachments = kind === 'messages' ? await encodeFiles(data.files, tr) : []
      // The operator may have signed out while FileReader was running.
      if (!pending.current.has(id)) return false
      await postWithDeadline(
        '/sessions/' + id + '/' + kind,
        kind === 'messages'
          ? {
              expectedStatus: 'human',
              role: 'operator',
              text: data.text.trim(),
              clientMessageId: data.clientMessageId,
              attachments,
            }
          : {},
      )
      if (kind === 'messages' && positions.get(id) === reading) positions.delete(id)
      if (kind === 'messages' || kind === 'end') update(id, { ...blankTicket, clientMessageId: undefined })
      if (kind !== 'messages' && shown.current === id)
        choose(kind === 'end' ? 'ended' : kind === 'pause' ? 'paused' : 'open')
      return true
    } catch (err) {
      update(id, { error: err instanceof Error ? tr(err.message) : tr('操作未成功，请稍后重试') })
      return false
    } finally {
      pending.current.delete(id)
      update(id, { busy: undefined })
    }
  }
  return (
    <main className="sc-desk">
      <header className="sc-desk-head">
        <Wordmark />
        <span>{tr('客服工作台')}</span>
        <div>
          <button
            className="btn sm sc-review"
            aria-label={tr(challenge === undefined ? '评测挑战' : '会话列表')}
            aria-pressed={challenge !== undefined}
            onClick={() => navigateHash(challenge === undefined ? 'quality?tab=challenges' : 'sessions')}
          >
            {challenge === undefined ? <Trophy size={16} /> : <Inbox size={16} />}
            <span>{tr(challenge === undefined ? '评测挑战' : '会话列表')}</span>
            {challenge === undefined && reviews > 0 && <b>{reviews}</b>}
          </button>
          <span className="sc-badge">
            <Headphones size={16} />
          </span>
          <strong className="ellipsis">{user.name}</strong>
          <PreferenceButton />
          <button
            type="button"
            className="icon-btn"
            aria-label={tr('退出登录')}
            title={tr('退出登录')}
            onClick={logout}
          >
            <LogOut size={17} />
          </button>
        </div>
      </header>
      {challenge !== undefined ? (
        <Suspense fallback={<p className="empty">{tr('正在加载')}</p>}>
          <Challenges
            key={challenge.sub + '/' + challenge.id}
            state={state}
            user={user}
            page="quality"
            id={challenge.id}
            sub={challenge.sub}
            go={(_, id, sub) =>
              navigateHash(
                'quality' +
                  (id ? '/' + encodeURIComponent(id) : '') +
                  '?tab=' +
                  (sub === 'annotations' ? 'annotations' : 'challenges'),
              )
            }
          />
        </Suspense>
      ) : (
        <div className={'sc-desk-body' + (open ? ' sc-selected' : '')}>
          <aside className="sc-inbox">
            <h2>
              <Inbox size={18} />
              {tr('会话列表')} <small>{list.length}</small>
              {!online ? (
                <small className="sc-monitor-offline" role="status">
                  {tr('正在重连')}
                </small>
              ) : (
                sessions.some((s) => s.sandbox) && (
                  <small className="sc-monitor-note">{tr('概览不含沙盒')}</small>
                )
              )}
            </h2>
            <DeskMonitor
              queues={queues}
              filter={filter}
              onPick={(queue, sessionId) => {
                search('')
                choose(sessionId || queue !== filter ? queue : 'open')
                select(sessionId ?? '')
                inbox.current?.scrollTo(0, 0)
                if (sessionId) view(true)
              }}
            />
            <label>
              <Search size={15} />
              <input
                type="search"
                aria-label={tr('搜索会话')}
                placeholder={tr('搜索客户或会话编号')}
                value={q}
                onChange={(e) => {
                  search(e.target.value)
                  select('')
                }}
              />
            </label>
            <ButtonGroup as="nav" variant="underline" className="sc-filters">
              {filters.map(([key, title]) => (
                <button
                  type="button"
                  key={key}
                  aria-pressed={key === filter}
                  onClick={() => {
                    choose(key)
                    select('')
                  }}
                >
                  {tr(title)}
                </button>
              ))}
            </ButtonGroup>
            <div ref={inbox}>
              {current && !list.includes(current) && (
                <div className="sc-filter-context" role="status">
                  <span>{tr('当前会话不在筛选结果中')}</span>
                  <button
                    className="btn sm"
                    onClick={() => {
                      search('')
                      choose(current.status === 'ended' ? 'ended' : 'open')
                    }}
                  >
                    {tr('定位当前会话')}
                  </button>
                </div>
              )}
              {list.map((s) => (
                <button
                  type="button"
                  className="sc-contact"
                  aria-pressed={current === s}
                  key={s.id}
                  onClick={() => {
                    select(s.id)
                    view(true)
                  }}
                >
                  <Avatar s={s} size={37} />
                  <span>
                    <span className="between">
                      <strong className="ellipsis">
                        {s.sandbox && <SandboxTag />}
                        {s.name}
                      </strong>
                      <time>{stamp(s.updatedAt)}</time>
                    </span>
                    <span className="ellipsis">
                      {tickets[s.id]?.busy === 'messages' ? (
                        <em className="sc-draft-label">{tr('发送中')}</em>
                      ) : tickets[s.id]?.error ? (
                        <em className="sc-draft-label failed">{tr('操作失败')}</em>
                      ) : tickets[s.id]?.text || tickets[s.id]?.files.length ? (
                        <em className="sc-draft-label">{tr('草稿')}</em>
                      ) : null}
                      {s.messages.at(-1)?.streaming ? (
                        <StreamingText message={s.messages.at(-1)!} fallback={tr('暂时没有消息')} />
                      ) : (
                        summary(s, tr)
                      )}
                    </span>
                    <span>
                      <ChannelIcon channel={s.channel} />
                      <span className="ellipsis">{phoneSummary(s, tr)}</span>
                      {!waitingForCall(s) && <Status value={s.status} />}
                      {!!s.unread && <b>{s.unread}</b>}
                    </span>
                  </span>
                </button>
              ))}
              {!list.length && <Empty>{tr('没有匹配的会话')}</Empty>}
            </div>
          </aside>
          {current && (!compact || open) ? (
            <Ticket
              key={current.id}
              session={current}
              online={online}
              positions={positions}
              jobs={jobs}
              back={() => view(false)}
              data={data}
              attach={(files) => edit({ files })}
              write={(text) => edit({ text })}
              perform={perform}
            />
          ) : (
            <section className="sc-no-ticket">
              <Inbox size={30} />
              <p>{tr('暂无可查看的会话')}</p>
            </section>
          )}
        </div>
      )}
    </main>
  )
}
