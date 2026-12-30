import { TurnProgress } from './TurnProgress'
import { CustomerHistory } from './CustomerHistory'
import { sendOnEnter } from './messageKeys'
import { useLiveTail } from './useLiveMotion'
import { receiptTitles } from './OrderFlowOutcome'
import { CatMark } from './CatMark'
import { useWaitingReply, postWithDeadline, useDelivery } from './delivery'
import { useT } from './i18n'
import { PreferenceButton } from './Preferences'
import { ResultCard } from './ResultCard'
import { AttachmentDraft, AttachmentPicker, MessageAttachments, encodeFiles } from './Attachments'
import { streamingText } from './streamingDrafts'
import { ReplyWait, StreamingText } from './streamingTokens'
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
} from 'lucide-react'
import { action, api, ApiError, Avatar, failed, Modal, stamp } from './ui'
import type { Identity } from './workspaceIdentity'
import type { RecognitionEvidence } from '../recognition'
import type { Message, Session } from '../shared'
import type { PublicVoice, VoiceMethod } from '../workspaceContracts'
import { useVoice } from './useVoice'
import { GuestVoiceModes, VoiceHint } from './GuestVoiceModes'
import { InterruptedReply } from './InterruptedReply'
import { SoundField } from './SoundField'
import { CallSignals } from './CallSignals'
import { CallTranscript, PauseButton, ReadButton, useCallPlayback } from './CallTranscript'
import './customer.css'
import './live-tail.css'

type CustomerProps = Identity<{ sessions: Session[]; voice: PublicVoice }>
type Draft = {
  text: string
  files: File[]
  clientMessageId: string
  forHuman?: boolean
  recognition?: RecognitionEvidence
}
type Operation = {
  key: string
  creating: boolean
  clientMessageId?: string
  kind: 'messages' | 'voice' | 'takeover' | 'end'
}

// Match the workspace navigation cache. Limit only disposable navigation
// metadata, never evict an unsent draft or its attachments.
function rememberRecent<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > 60) cache.delete(cache.keys().next().value!)
}

export function Customer({ state, user, logout, online, leaving }: CustomerProps) {
  const tr = useT('support')
  const [key, select] = useState(state.sessions[0]?.id || '')
  const [voice, call] = useState(false)
  const [method, setMethod] = useState<VoiceMethod>('cascade')
  const [early, setEarly] = useState(false)
  const [history, show] = useState(false)
  const [joining, start] = useState(false)
  // Drafts are local to this signed-in customer. The empty key holds the
  // composer before the first server conversation has been created.
  const [drafts, edit] = useState<Record<string, Draft>>({})
  const [confirmDraft, setConfirmDraft] = useState<string>()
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
  // Compare the saved visit by identity on delivery. A reader can return
  // to exactly the same offset after the stream has echoed their message.
  const positions = useRef(new Map<string, { top: number }>())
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
    else rememberRecent(positions.current, key, { top: el.scrollTop })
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
  const sending = pending.findLast((op) => op.key === key && op.kind === 'messages')
  const working = !!sending
  const navigating = leaving || joining || pending.some((op) => op.creating || op.kind === 'voice')
  const locked = navigating || pending.some((op) => op.key === key)
  // A confirmed message only needs its original receipt, even after a handoff
  // or closure. Never move it into a new conversation for a retry.
  const delivered =
    draft &&
    s &&
    (s.status === 'ended' || (draft.forHuman && s.status === 'active')) &&
    s.messages.some((m) => m.role === 'user' && m.clientMessageId === draft.clientMessageId)
  const changedRecipient =
    draft?.forHuman && !delivered && !locked && (s?.status === 'active' || s?.status === 'ended')
  useEffect(() => {
    if (!changedRecipient) setConfirmDraft(undefined)
  }, [changedRecipient])
  function write(text: string, files: File[]) {
    if (locked) return
    const clientMessageId = crypto.randomUUID()
    edit((old) => {
      const next = { ...old }
      if (text || files.length)
        next[key] = { text, files, clientMessageId, forHuman: old[key]?.forHuman || s?.status === 'human' }
      else delete next[key]
      return next
    })
  }
  const attach = (files: File[]) => write(text, files)
  const { activity, onPlayback } = useCallPlayback(key)
  const mic = useVoice({
    onPlayback,
    session: s,
    state: state.voice,
    method,
    early,
    delivering: working,
    onPartial(value, speechId, recognition) {
      if (s?.status === 'active')
        void action('/sessions/' + key + '/partial', {
          text: value,
          speechId,
          recognition,
          turnId: s.pendingReply?.turnId ?? null,
        })
    },
    onFinal(text, clientMessageId, echoed, recognition) {
      return run('messages', { text, files: [], clientMessageId, recognition }, echoed)
    },
    clientMessageId: sending?.clientMessageId,
  })
  const controls = {
    disabled: leaving,
    events: activity?.events,
    replay: (message: Message) => void mic.speak(streamingText(message), message.id, 'manual'),
    pause: mic.pause,
    stop: mic.silence,
  }
  const recent = s?.messages.at(-1)
  const reply = recent?.outcome ? recent : mic.latest
  const opening = joining || !!mic.opening
  const played = useRef(reply?.id)
  const human = s?.status === 'human'
  const phase = activity?.latest.phase
  const generating = !!(working || s?.pendingReply || reply?.streaming)
  const playbackMessage = activity && s?.messages.findLast((m) => m.id === activity.latest.messageId)
  const replayDisabled = !!(leaving || opening || generating || mic.speaking || mic.recognizing || !active)
  // A new route requires a fresh socket. Revoking a route always leaves the
  // microphone off; the visitor can restart it on the available path.
  useLayoutEffect(() => {
    if (human || !state.voice.realtime || (method === 'hybrid' && !state.voice.tts)) {
      setMethod('cascade')
      setEarly(false)
    } else if (!state.voice.earlyVoice) setEarly(false)
  }, [method, human, state.voice.realtime, state.voice.tts, state.voice.earlyVoice])
  const voiceModes = (
    <GuestVoiceModes
      voice={state.voice}
      method={method}
      early={early}
      human={human}
      locked={locked || opening || mic.recognizing || !!s?.pendingReply || !!reply?.streaming}
      listening={mic.listening}
      onEarly={setEarly}
      onChange={(next) => {
        if (next === method) return
        const resume = voice && mic.listening
        mic.stop()
        played.current = reply?.id
        setEarly(false)
        setMethod(next)
        start(resume)
      }}
    />
  )
  // Keep the operation tied to the originating conversation even when a
  // different chat is opened while the HTTP response is still in flight.
  async function run(kind: Operation['kind'], outgoing?: Draft, speechEchoed?: () => boolean) {
    if (leaving || joining || (!speechEchoed && locked) || (!active && speechEchoed)) return
    if (kind !== 'end' && s?.status === 'paused') return
    if (
      [...inflight.current].some(
        (op) => op.creating || (op.key === key && (!speechEchoed || op.kind !== 'messages')),
      )
    )
      return
    // Bind the send to the recipient the customer saw, before any upload.
    const expectedStatus = s?.status === 'human' ? 'human' : 'active'
    const op: Operation = {
      kind,
      key,
      clientMessageId: outgoing?.clientMessageId,
      creating: !active && !(delivered && outgoing === draft),
    }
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
          expectedStatus,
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
      } else {
        // The customer may type or attach files before choosing a person.
        if (kind === 'takeover' && draft && !delivered)
          edit((old) =>
            old[op.key]?.clientMessageId === draft.clientMessageId
              ? { ...old, [op.key]: { ...draft, forHuman: true } }
              : old,
          )
        await postWithDeadline('/sessions/' + op.key + '/' + kind, {})
      }
      return true
    } catch (e) {
      if (speechEchoed?.()) return true
      if (!inflight.current.has(op)) return
      if (outgoing)
        edit((old) => {
          const prior = old[op.key]
          if (prior && prior.clientMessageId !== outgoing.clientMessageId) return old
          return { ...old, [op.key]: { ...outgoing, forHuman: outgoing.forHuman || s?.status === 'human' } }
        })
      if (
        outgoing &&
        e instanceof ApiError &&
        e.status === 409 &&
        e.message === '会话状态已变化，请核对发送身份后重试'
      )
        failed(new Error('接待状态已变化，消息未发送。请确认接待方式后重试。'))
      else failed(e)
    } finally {
      inflight.current.delete(op)
      refresh()
    }
  }
  function send(value: string, mode: 'text' | 'quick' = 'quick') {
    if (mode === 'text') {
      if (!draft || (!text.trim() && !files.length)) return
      if (changedRecipient) setConfirmDraft(draft.clientMessageId)
      else void run('messages', draft)
    } else if (value.trim() && !draft && !locked) {
      void run('messages', { text: value, files: [], clientMessageId: crypto.randomUUID() })
    }
  }
  function stop() {
    call(false)
    start(false)
    setEarly(false)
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
  const receipt = working ? s?.messages.findLast((m) => m.role === 'user')?.clientMessageId : undefined
  const echoed = !!draft && receipt === draft.clientMessageId
  const submitting = working && !recent?.streaming && receipt !== sending.clientMessageId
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
      el.scrollTop = positions.current.get(key)?.top ?? el.scrollHeight
      setAway(positions.current.has(key))
    }
    pendingHit.current = undefined
    // Clearing the draft also clears echoed. That receipt is not a new
    // message and may arrive before the browser dispatches a scroll event.
  }, [key, voice, matched, recent?.id])
  // Keep a live receipt visible when the viewport or keyboard changes size,
  // but never pull the reader away from an older message.
  useLayoutEffect(() => {
    const el = view.current
    if (voice || !el || !recent?.outcome) return
    const observer = new ResizeObserver(() => {
      if (!positions.current.has(key)) el.scrollTop = el.scrollHeight
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [key, voice, recent?.outcome])
  useEffect(() => {
    if ((!active || s.status === 'paused') && voice && s) stop()
    if (!reply || (reply.streaming && !reply.voiceLead) || reply.id === played.current) return
    if (!reply.streaming) played.current = reply.id
    // Native audio arrives over the microphone socket. The corresponding
    // history entry must not also trigger speech synthesis on the SSE path.
    if (reply.nativeVoice || (method === 'native' && !state.voice.tts)) return
    if (voice && reply.role === 'assistant' && active) mic.readReply(reply)
  }, [key, reply?.id, reply?.text, reply?.streaming, reply?.voiceLead, s?.status])
  function switchTo(id = '', pointer?: string, hit?: string) {
    rememberPosition()
    pendingHit.current = hit
    mark(hit)
    if (hit && hit === matched && id === key && target.current) {
      target.current.scrollIntoView({ block: 'center' })
      pendingHit.current = undefined
    }
    stop()
    setConfirmDraft(undefined)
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
          <CatMark size={34} motion />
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
      <div
        className={voice ? 'portal-stream guest-on-call' : 'portal-stream'}
        ref={view}
        onScroll={rememberPosition}
      >
        {voice ? (
          <div className="guest-call-layout">
            <div className="voice-call">
              <div className="call-field">
                <SoundField
                  level={mic.level}
                  speaking={phase === 'playing'}
                  active={!!active}
                  avatar={false}
                />
                <CallSignals
                  key={key}
                  userId={user.id}
                  session={s}
                  activity={activity?.latest}
                  recognizing={mic.recognizing}
                  preview={mic.interim ? mic.estimate?.labels[0] : undefined}
                />
              </div>
              <h1>
                {opening
                  ? mic.opening === 'connecting'
                    ? tr('正在连接语音服务')
                    : tr('等待麦克风权限')
                  : phase === 'paused'
                    ? tr('播放暂停')
                    : phase === 'synthesizing'
                      ? tr('正在合成')
                      : phase === 'playing'
                        ? tr('正在回答')
                        : mic.recognizing
                          ? tr('正在转写')
                          : reply?.streaming
                            ? tr('正在生成回复')
                            : generating
                              ? tr(human ? '正在发送…' : '正在处理')
                              : mic.listening
                                ? tr('正在聆听')
                                : tr('麦克风已关闭')}
              </h1>
              <p>
                {mic.interim ||
                  (mic.speaking && playbackMessage?.text) ||
                  (reply?.streaming ? (
                    <StreamingText message={reply} fallback={waitingText || tr('您可以直接说出问题')} />
                  ) : (
                    waitingText ||
                    (reply?.interrupted && !mic.speaking
                      ? tr('回复已打断，对话已保留，可以继续。')
                      : reply?.text) ||
                    tr('您可以直接说出问题')
                  ))}
              </p>
              {mic.estimate && <VoiceHint value={mic.estimate} interim={!!mic.interim} />}
              {human && <small role="status">{tr('语音会转成文字发给人工客服。')}</small>}
              {mic.error && (
                <p className="danger" role="alert">
                  {tr(mic.error)}
                  {!mic.captureError && phase === 'failed' && playbackMessage && (
                    <button
                      className="btn sm"
                      type="button"
                      disabled={replayDisabled}
                      onClick={() => controls.replay(playbackMessage)}
                    >
                      {tr('重试朗读')}
                    </button>
                  )}
                </p>
              )}
              {voiceModes}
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
                <PauseButton activity={activity?.latest} pause={mic.pause} />
                {(mic.speaking || generating) && (
                  <button
                    className="btn"
                    onClick={
                      mic.speaking && activity?.latest.source === 'manual' ? mic.silence : mic.interrupt
                    }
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
            <CallTranscript
              key={key}
              messages={s?.messages ?? []}
              interim={mic.interim}
              controls={{ ...controls, disabled: replayDisabled }}
            />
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
                  <Avatar size={76} greet />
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
                  data-outcome={m.outcome}
                  ref={matched === m.id ? target : undefined}
                  data-match={matched === m.id || undefined}
                >
                  {m.role !== 'user' && <Avatar size={32} />}
                  <div>
                    {(m.text || m.streaming) && (
                      <p role={m.outcome && m === recent ? 'status' : undefined}>
                        {m.outcome && <strong>{tr(receiptTitles[m.outcome])}</strong>}
                        {m.streaming ? (
                          <StreamingText
                            message={m}
                            fallback={<ReplyWait>{waitingText || tr('正在输入…')}</ReplyWait>}
                          />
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
                    <TurnProgress message={m} />
                    <small>
                      {m.role === 'operator' ? tr('人工客服 · ') : ''}
                      {stamp(m.createdAt)}
                      <InterruptedReply message={m} />
                      <ReadButton message={m} controls={controls} />
                    </small>
                  </div>
                </div>
              ))}
              {(submitting || ((working || waitingText) && recent?.role !== 'assistant')) && (
                <p className="muted">
                  <ReplyWait>{submitting ? tr('正在发送…') : waitingText || tr('正在查询…')}</ReplyWait>
                </p>
              )}
              {mic.error && <p className="danger">{tr(mic.error)}</p>}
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
          {voiceModes}
          <div className="portal-tools">
            <button
              data-attention={(s?.status === 'active' && recent?.outcome === 'uncertain') || undefined}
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
          {changedRecipient && (
            <p className="portal-paused" role="alert">
              {s.status === 'ended' ? tr('本次咨询已结束，草稿已保留。') : tr('已切回智能客服，草稿已保留。')}
            </p>
          )}
          <AttachmentDraft files={files} change={attach} disabled={locked} />
          <form
            aria-busy={submitting}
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
              className="btn primary"
              aria-label={tr('发送')}
              disabled={(!text.trim() && !files.length) || locked || s?.status === 'paused'}
            >
              <ArrowUp size={20} />
            </button>
          </form>
        </footer>
      )}
      {changedRecipient && confirmDraft === draft.clientMessageId && (
        <Modal title={tr('确认发送对象')} width={430} onClose={() => setConfirmDraft(undefined)}>
          <div className="form">
            <p>
              {s.status === 'ended' && tr('继续将开启新咨询。')}
              {files.length
                ? tr('重新转人工会保留草稿和附件。选择智能客服会立即发送消息和附件。')
                : tr('重新转人工会保留草稿。选择智能客服会立即发送消息。')}
            </p>
            <div className="portal-recipient-actions">
              <button className="btn" onClick={() => setConfirmDraft(undefined)}>
                {tr('取消')}
              </button>
              <button
                className="btn"
                onClick={() => {
                  setConfirmDraft(undefined)
                  void run('messages', draft)
                }}
              >
                {tr('发给智能客服')}
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  setConfirmDraft(undefined)
                  void run('takeover')
                }}
              >
                {tr('重新转人工')}
              </button>
            </div>
          </div>
        </Modal>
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
