import { CustomerHistory } from './CustomerHistory'
import { sendOnEnter } from './messageKeys'
import { useLiveTail } from './useLiveMotion'
import { CatMark } from './CatMark'
import { useWaitingReply, postWithDeadline, useDelivery } from './delivery'
import { useT } from './i18n'
import { PreferenceButton } from './Preferences'
import { ResultCard } from './ResultCard'
import { AttachmentDraft, AttachmentPicker, MessageAttachments, encodeFiles } from './Attachments'
import { streamingText } from './streamingDrafts'
import { StreamingText } from './streamingTokens'
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  AudioLines,
  ChevronRight,
  Headset,
  History,
  LogOut,
  PackageSearch,
  ShieldCheck,
  Mic,
  MicOff,
  Plus,
  Square,
  Truck,
  Volume2,
} from 'lucide-react'
import { action, api, Avatar, failed, stamp } from './ui'
import type { Identity } from './workspaceIdentity'
import type { RecognitionEvidence } from '../recognition'
import type { Session } from '../shared'
import type { PublicVoice } from '../workspaceContracts'
import { useVoice } from './useVoice'
import { SoundField } from './SoundField'
import './customer.css'

type CustomerProps = Identity<{ sessions: Session[]; voice: PublicVoice }>
type Draft = { text: string; files: File[]; clientMessageId: string; recognition?: RecognitionEvidence }
type Operation = { key: string; creating: boolean; kind: 'messages' | 'voice' | 'takeover' | 'end' }

// Match the workspace navigation cache. Limit only disposable navigation
// metadata, never evict an unsent draft or its attachments.
function rememberRecent<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > 60) cache.delete(cache.keys().next().value!)
}

export function Customer({ state, user, logout, online, leaving }: CustomerProps) {
  const tr = useT()
  const [key, select] = useState(state.sessions[0]?.id || '')
  const [voice, call] = useState(false)
  const [history, show] = useState(false)
  const [joining, start] = useState(false)
  // Drafts are local to this signed-in customer. The empty key holds the
  // composer before the first server conversation has been created.
  const [drafts, edit] = useState<Record<string, Draft>>({})
  const deliver = useDelivery(state.sessions)
  const draft = drafts[key]
  const text = draft?.text || ''
  const files = draft?.files || []
  const attempts = useRef(new Map<string, string>())
  const inflight = useRef(new Set<Operation>())
  const [pending, update] = useState<Operation[]>([])
  useLayoutEffect(() => {
    const requests = inflight.current
    return () => requests.clear()
  }, [])
  const view = useRef<HTMLDivElement>(null)
  // A browser entry contains only a random pointer. The mapping, drafts and
  // scroll offsets all die with this customer's signed-in component.
  const entry = useRef('')
  const visits = useRef(new Map<string, string>())
  const positions = useRef(new Map<string, number>())
  const [away, setAway] = useState(false)
  const [matched, mark] = useState<string>()
  const target = useRef<HTMLDivElement>(null)
  const pendingHit = useRef<string>(undefined)
  function markVisit(id: string, replace = false) {
    const pointer = crypto.randomUUID()
    const state = { ...window.history.state, consultation: pointer }
    if (replace) window.history.replaceState(state, '')
    else window.history.pushState(state, '')
    entry.current = pointer
    rememberRecent(visits.current, pointer, id)
  }
  function rememberPosition() {
    const el = view.current
    if (!el || voice) return
    const reading = el.scrollHeight - el.clientHeight - el.scrollTop >= 24
    if (!reading) positions.current.delete(key)
    else rememberRecent(positions.current, key, el.scrollTop)
    setAway(reading)
  }
  const [created, remember] = useState<Session>()
  const sessions =
    created && !state.sessions.some((s) => s.id === created.id)
      ? [created, ...state.sessions]
      : state.sessions
  const s = sessions.find((s) => s.id === key)
  const waitingText = useWaitingReply(s)
  const active = s && s.status !== 'ended'
  const working = pending.some((op) => op.key === key && op.kind === 'messages')
  const navigating = leaving || joining || pending.some((op) => op.creating || op.kind === 'voice')
  const locked = navigating || pending.some((op) => op.key === key)
  function write(text: string, files: File[]) {
    if (locked) return
    const clientMessageId = crypto.randomUUID()
    edit((old) => {
      const next = { ...old }
      if (text || files.length) next[key] = { text, files, clientMessageId }
      else delete next[key]
      return next
    })
  }
  const attach = (files: File[]) => write(text, files)
  const interrupt = () => void action('/sessions/' + key + '/interrupt')
  const mic = useVoice({
    session: s,
    state: state.voice,
    delivering: working,
    onPartial(value, recognition) {
      if (s?.status === 'active') void action('/sessions/' + key + '/partial', { text: value, recognition })
    },
    onFinal(value, speechId, recognition) {
      void send(value, 'speech', speechId, recognition)
    },
    onInterrupt: interrupt,
  })
  const recent = s?.messages.at(-1)
  const reply = mic.latest
  const opening = joining || !!mic.opening
  const played = useRef(reply?.id)
  // Keep the operation tied to the originating conversation even when a
  // different chat is opened while the HTTP response is still in flight.
  async function run(kind: Operation['kind'], outgoing?: Draft, speech = false) {
    if (leaving || joining || (!speech && locked) || (!active && speech)) return
    if (kind !== 'end' && s?.status === 'paused') return
    if (
      [...inflight.current].some(
        (op) => op.creating || (op.key === key && (!speech || op.kind !== 'messages')),
      )
    )
      return
    // A lost acknowledgement may be followed by the agent closing the chat.
    // Retry against the original receipt instead of sending to a new chat.
    const delivered =
      s?.status === 'ended' &&
      draft &&
      s.messages.some((m) => m.role === 'user' && m.clientMessageId === draft.clientMessageId)
    const op: Operation = { kind, key, creating: !active && !(delivered && outgoing === draft) }
    const originEntry = entry.current
    inflight.current.add(op)
    const refresh = () => update(Array.from(inflight.current, (item) => ({ ...item })))
    refresh()
    try {
      if (op.creating) {
        const channel = kind === 'voice' ? 'voice' : 'chat'
        const attempt = key + ':' + channel
        const clientSessionId = attempts.current.get(attempt) || crypto.randomUUID()
        attempts.current.set(attempt, clientSessionId)
        const session = await api<Session>(
          '/sessions',
          { channel, clientSessionId },
          'POST',
          AbortSignal.timeout(15000),
        )
        if (!inflight.current.has(op)) return
        attempts.current.delete(attempt)
        remember(session)
        // Back/forward is available even during session creation. Complete the
        // original send in the background without switching chats or opening
        // the microphone on the page the customer has since returned to.
        const here = entry.current === originEntry
        if (here && key && key !== session.id) markVisit(session.id)
        else rememberRecent(visits.current, originEntry, session.id)
        if (here) select(session.id)
        edit((old) => {
          if (delivered || !old[key] || old[session.id]) return old
          const next = { ...old, [session.id]: old[key] }
          delete next[key]
          return next
        })
        op.key = session.id
        op.creating = false
        refresh()
        if (!here && kind === 'voice') return
      }
      if (kind === 'voice') {
        call(true)
        start(true)
      } else if (outgoing) {
        const attachments = await encodeFiles(outgoing.files, tr)
        if (!inflight.current.has(op)) return
        const reading = positions.current.get(op.key)
        await deliver(op.key, {
          role: 'user',
          text: outgoing.text,
          clientMessageId: outgoing.clientMessageId,
          recognition: outgoing.recognition,
          attachments,
        })
        // A failed send must not unpin the history on reconnect. Respect a
        // new reading position chosen while the reply was being generated.
        if (positions.current.get(op.key) === reading) positions.current.delete(op.key)
        edit((old) => {
          const origin = old[op.key]?.clientMessageId === outgoing.clientMessageId ? op.key : key
          if (old[origin]?.clientMessageId !== outgoing.clientMessageId) return old
          const next = { ...old }
          delete next[origin]
          return next
        })
      } else await postWithDeadline('/sessions/' + op.key + '/' + kind, {})
    } catch (e) {
      if (!inflight.current.has(op)) return
      if (outgoing) edit((old) => (old[op.key] ? old : { ...old, [op.key]: outgoing }))
      failed(e)
    } finally {
      inflight.current.delete(op)
      refresh()
    }
  }
  function send(
    value: string,
    mode: 'text' | 'speech' | 'quick' = 'quick',
    speechId?: string,
    recognition?: RecognitionEvidence,
  ) {
    if (mode === 'text') {
      if (draft && (text.trim() || files.length)) void run('messages', draft)
    } else if (value.trim() && (mode === 'speech' || (!draft && !locked))) {
      void run(
        'messages',
        { text: value, files: [], clientMessageId: speechId ?? crypto.randomUUID(), recognition },
        mode === 'speech',
      )
    }
  }
  function stop() {
    call(false)
    start(false)
    mic.stop()
  }
  function signOut() {
    if (leaving) return
    // Release audio immediately. Even if logout fails, a late session receipt
    // must not open the microphone without a new, explicit request.
    stop()
    for (const op of inflight.current) if (op.kind === 'voice') inflight.current.delete(op)
    update((items) => items.filter((item) => item.kind !== 'voice'))
    logout()
  }
  useEffect(() => {
    if (s && joining) {
      start(false)
      void mic.start()
    }
  }, [s?.id, joining])
  // The stream can confirm the outgoing message well before the HTTP
  // response. Follow that receipt once, not every subsequent reply token.
  const echoed =
    working &&
    !!draft &&
    s?.messages.findLast((m) => m.role === 'user')?.clientMessageId === draft.clientMessageId
  useLayoutEffect(() => {
    if (echoed) {
      positions.current.delete(key)
      mark(undefined)
    }
  }, [key, echoed])
  const body = useLiveTail(
    voice ? undefined : key,
    s?.messages,
    !voice && !away && !matched && !positions.current.has(key),
  )
  function latest() {
    mark(undefined)
    positions.current.delete(key)
    setAway(false)
    if (view.current) view.current.scrollTop = view.current.scrollHeight
  }
  useLayoutEffect(() => {
    const el = view.current
    if (!el || voice) return
    if (pendingHit.current && target.current) {
      const row = target.current.getBoundingClientRect()
      el.scrollTop +=
        row.top - el.getBoundingClientRect().top - Math.max(0, (el.clientHeight - row.height) / 2)
      rememberPosition()
    } else {
      el.scrollTop = positions.current.get(key) ?? el.scrollHeight
      setAway(positions.current.has(key))
    }
    pendingHit.current = undefined
  }, [key, voice, matched, recent?.id, echoed])
  useEffect(() => {
    if ((!active || s.status === 'paused') && voice && s) stop()
    if (!reply || reply.streaming || reply.id === played.current) return
    played.current = reply.id
    if (voice && reply.role === 'assistant' && active) void mic.speak(reply.text, reply.id)
  }, [key, reply?.id, reply?.text, reply?.streaming, s?.status])
  function switchTo(id = '', pointer?: string, hit?: string) {
    rememberPosition()
    pendingHit.current = hit
    mark(hit)
    if (hit && hit === matched && id === key && target.current) {
      target.current.scrollIntoView({ block: 'center' })
      pendingHit.current = undefined
    }
    stop()
    show(false)
    if (pointer) entry.current = pointer
    else if (key !== id) markVisit(id)
    select(id)
    played.current = sessions.find((x) => x.id === id)?.messages.at(-1)?.id
  }
  const restore = useEffectEvent((event: PopStateEvent) => {
    const pointer = event.state?.consultation
    const id = visits.current.get(pointer)
    // Entries from before a reload or logout do not identify this account.
    if (id === undefined) markVisit(key, true)
    else switchTo(id, pointer)
  })
  useLayoutEffect(() => {
    markVisit(key, true)
    const pop = (event: PopStateEvent) => restore(event)
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [])
  return (
    <main className="portal">
      <header>
        <div style={{ gap: 6 }}>
          <CatMark size={34} />
          <div>
            <strong style={{ fontSize: 'clamp(15px, 4.5vw, 18px)' }}>{tr('客服喵')}</strong>
            <span aria-live="polite" aria-atomic="true" style={{ marginLeft: 0, gap: 5 }}>
              <i className={'dot' + (online ? '' : ' ended')} />
              {online ? tr('在线') : tr('正在连接')}
            </span>
          </div>
        </div>
        <div style={{ gap: 'clamp(0px, 5vw - 16px, 10px)' }}>
          <PreferenceButton />
          <button
            className="icon-btn"
            aria-label={tr('咨询记录')}
            disabled={navigating}
            onClick={() => show(true)}
          >
            <History size={19} />
          </button>
          <button
            className="icon-btn"
            aria-label={tr('新咨询')}
            disabled={navigating}
            onClick={() => switchTo()}
          >
            <Plus size={19} />
          </button>
          <button
            className="icon-btn"
            aria-label={tr('退出')}
            title={user.name + tr(' · 退出')}
            disabled={leaving}
            aria-busy={leaving}
            onClick={signOut}
          >
            <LogOut size={17} />
          </button>
        </div>
      </header>
      <div className="portal-stream" ref={view} onScroll={rememberPosition}>
        {voice ? (
          <div className="voice-call">
            <SoundField level={mic.level} speaking={mic.speaking} active={!!active} avatar={false} />
            <h1>
              {opening
                ? mic.opening === 'connecting'
                  ? tr('正在连接语音服务')
                  : tr('等待麦克风权限')
                : mic.speaking
                  ? tr('正在回答')
                  : working
                    ? tr('正在处理')
                    : mic.listening
                      ? tr('正在聆听')
                      : tr('麦克风已关闭')}
            </h1>
            <p>
              {mic.interim ||
                (reply?.streaming ? (
                  <StreamingText message={reply} fallback={waitingText || tr('您可以直接说出问题')} />
                ) : (
                  waitingText || reply?.text || tr('您可以直接说出问题')
                ))}
            </p>
            {mic.error && <p className="danger">{mic.error}</p>}
            <div className="row">
              <button
                className="btn"
                onClick={() => {
                  if (opening || mic.listening) {
                    start(false)
                    mic.mute()
                  } else void mic.start()
                }}
              >
                {mic.listening ? <Mic size={16} /> : <MicOff size={16} />}
                {opening ? tr('取消开启麦克风') : mic.listening ? tr('静音') : tr('打开麦克风')}
              </button>
              {(mic.speaking || working) && (
                <button
                  className="btn"
                  onClick={() => {
                    mic.silence()
                    interrupt()
                  }}
                >
                  <Square size={14} />
                  {tr('打断')}
                </button>
              )}
              <button className="btn primary" onClick={stop}>
                {tr('返回文字')}
              </button>
            </div>
          </div>
        ) : (
          <>
            {!s?.messages.length && (
              <div className="portal-start">
                <div className="portal-greeting" aria-hidden="true">
                  <span className="portal-wave">
                    {[7, 14, 24, 12, 34, 56, 32, 17, 23].map((h, i) => (
                      <i key={i} style={{ height: h }} />
                    ))}
                  </span>
                  <Avatar size={76} />
                  <span className="portal-wave">
                    {[23, 17, 32, 56, 34, 12, 24, 14, 7].map((h, i) => (
                      <i key={i} style={{ height: h }} />
                    ))}
                  </span>
                </div>
                <h1>{tr('您好，想咨询什么？')}</h1>
                <p>{tr('输入您的问题，或者直接和我说话。')}</p>
                <div className="questions">
                  {['帮我查一下昨天的订单', '查询包裹的物流进度', '耳机保修多久？'].map((query, i) => (
                    <button
                      key={query}
                      disabled={locked || !!files.length || !!text || s?.status === 'paused'}
                      onClick={() => void send(query)}
                    >
                      <span className="question-icon">
                        {i === 0 ? (
                          <PackageSearch size={21} />
                        ) : i === 1 ? (
                          <Truck size={21} />
                        ) : (
                          <ShieldCheck size={21} />
                        )}
                      </span>
                      {query}
                      <ChevronRight size={15} />
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div ref={body}>
              {s?.messages.map((m) => (
                <div
                  className={'portal-turn ' + m.role}
                  key={m.id}
                  data-live-item=""
                  ref={matched === m.id ? target : undefined}
                  data-match={matched === m.id || undefined}
                >
                  {m.role !== 'user' && <Avatar size={32} />}
                  <div>
                    {(m.text || m.streaming) && (
                      <p>
                        {m.streaming ? (
                          <StreamingText message={m} fallback={waitingText || tr('正在输入…')} />
                        ) : (
                          m.text
                        )}
                      </p>
                    )}
                    <MessageAttachments files={m.attachments} />
                    {m.card && (
                      <ResultCard
                        card={m.card}
                        onSend={
                          active && !locked && !text && !files.length && s.status === 'active'
                            ? (value) => void send(value)
                            : undefined
                        }
                      />
                    )}
                    {m.source && (
                      <small className="knowledge-source">
                        {tr('参考 ·')} {m.source.title}
                      </small>
                    )}
                    <small>
                      {m.role === 'operator' ? tr('人工客服 · ') : ''}
                      {stamp(m.createdAt)}
                      {m.role === 'assistant' && (
                        <button
                          title={tr('朗读')}
                          disabled={leaving}
                          onClick={() =>
                            mic.speaking ? mic.silence() : void mic.speak(streamingText(m), m.id, 'manual')
                          }
                        >
                          <Volume2 size={13} />
                        </button>
                      )}
                    </small>
                  </div>
                </div>
              ))}
              {(working || waitingText) && recent?.role !== 'assistant' && (
                <p className="muted">{waitingText || tr('正在查询…')}</p>
              )}
              {mic.error && <p className="danger">{mic.error}</p>}
            </div>
          </>
        )}
      </div>
      {!voice && (
        <footer>
          {(away || matched) && (
            <div className="portal-latest">
              <button className="btn sm" onClick={latest}>
                <ArrowDown size={14} />
                {tr('回到最新')}
              </button>
            </div>
          )}
          <div className="portal-tools">
            <button
              disabled={locked || s?.status === 'human' || s?.status === 'paused'}
              onClick={() => void run('takeover')}
            >
              <Headset size={15} />
              {s?.status === 'human' ? tr('已转人工') : tr('转人工')}
            </button>
            <button disabled={locked || s?.status === 'paused'} onClick={() => void run('voice')}>
              <AudioLines size={16} />
              {tr('语音咨询')}
            </button>
            {active && (
              <button disabled={locked} onClick={() => void run('end')}>
                {tr('结束咨询')}
              </button>
            )}
          </div>
          {s?.status === 'paused' && <p className="portal-paused">{tr('接待已暂停')}</p>}
          <AttachmentDraft files={files} change={attach} disabled={locked} />
          <form
            onSubmit={(e) => {
              e.preventDefault()
              send(text, 'text')
            }}
          >
            <AttachmentPicker files={files} change={attach} disabled={locked || s?.status === 'paused'} />
            <textarea
              rows={1}
              onKeyDown={(e) => sendOnEnter(e, () => send(text, 'text'))}
              maxLength={12000}
              readOnly={locked}
              value={text}
              onChange={(e) => write(e.target.value, files)}
              aria-label={tr('输入消息')}
              placeholder={
                s?.status === 'ended' ? tr('本次咨询已结束，发送消息开始新咨询') : tr('请输入您的问题…')
              }
            />
            <button
              aria-label={tr('发送')}
              disabled={(!text.trim() && !files.length) || locked || s?.status === 'paused'}
            >
              <ArrowUp size={20} />
            </button>
          </form>
        </footer>
      )}
      {history && (
        <CustomerHistory
          sessions={sessions}
          current={key}
          drafts={drafts}
          sending={new Set(pending.filter((op) => op.kind === 'messages').map((op) => op.key))}
          open={(id, hit) => switchTo(id, undefined, hit)}
          close={() => show(false)}
        />
      )}
    </main>
  )
}
