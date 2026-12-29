import { RangeInput } from './RangeInput'
import { ButtonGroup } from './ButtonGroup'
import { StreamingText } from './streamingTokens'
import { DialogueText, LinkedMessage } from './DialogueText'
import { MessageSchedule } from './MessageSchedule'
import { DialogueScope } from './DialogueScope'
import { LivePrediction, ReplayButton, CurrentSignal } from './IntentSignals'
import { SignalSwitch } from './Preferences'
import { useLiveTail, useLiveSignal } from './useLiveMotion'
import { useWaitingReply } from './delivery'
import { postWithDeadline, useDelivery } from './delivery'
import { useT } from './i18n'
import { seedVisitState, useVisibleSession, useVisitState, visit } from './navigation'
import { emptySandbox, parseSandbox, SandboxPanel, type SandboxDraft } from './Sandbox'
import { IntentMeteors, EffectSwitch, useIntentEffect } from './IntentMeteors'
import { ResultCard } from './ResultCard'
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CatColorContext, agentCatColor } from './CatMark'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  AudioLines,
  FlaskConical,
  History,
  LoaderCircle,
  MessageSquareText,
  Mic,
  MicOff,
  MonitorPlay,
  Phone,
  PhoneOff,
  Play,
  SlidersHorizontal,
  Square,
  UserRoundCheck,
  Volume2,
  VolumeX,
  AudioWaveform,
  UploadCloud,
} from 'lucide-react'
import { action, failed, Avatar, Modal, stamp, type PageProps } from './ui'
import { normalizeRecognition, type RecognitionEvidence } from '../recognition'
import type { Session } from '../shared'
import { useVoice, voiceRequest } from './useVoice'
import { InterruptedReply } from './InterruptedReply'
import { SoundField } from './SoundField'
import { PhoneBar, type Dial } from './PhoneBar'
import { phoneStatus, waitingForCall } from './phoneView'
import { IntentInfo, Timeline } from './SessionInspection'
import './live-tail.css'
import './voice.css'
import './voice-simulation.css'

type Mode = 'voice' | 'phone' | 'avatar'
type Settings = { agent: string; latency: number; fail: boolean; sandbox?: SandboxDraft }
const modes: Mode[] = ['voice', 'phone', 'avatar']
const samples = [
  '请帮我查询一下昨天的订单。',
  '如果没发货就帮我取消。',
  '不是这个订单，我说的是 SC20260519。',
]
const labels = { voice: '实时语音', phone: '电话仿真', avatar: '虚拟形象' }
const empty = (n: number) => String(n).padStart(2, '0')
const duration = (ms: number) => empty(Math.floor(ms / 60000)) + ':' + empty(Math.floor(ms / 1000) % 60)

export function Voice(props: PageProps) {
  const tr = useT()

  const { state, page, go, id, leaving } = props
  const effects = useIntentEffect(props.user?.id)
  const deliver = useDelivery(state.sessions)
  const sim = page === 'simulator'
  const [remembered, remember] = useVisitState<string | undefined>('voice.session', undefined)
  const existing = state.sessions.find((s) => s.id === (remembered || id))
  const routeMode = modes.find((m) => m === props.sub) || (sim ? 'phone' : 'voice')
  const [mode, setMode] = useState<Mode>(routeMode)
  const [dial, configureDial] = useVisitState<Dial>('voice.dial', {
    direction: existing?.phone?.direction ?? 'inbound',
    purpose: existing?.phone?.purpose ?? '订单服务回访',
    contactId: existing?.phone?.contactId ?? 'DEMO-001',
  })
  const [settling, settle] = useState(false)
  const [agent, choose] = useVisitState(
    'voice.agent',
    state.agents.find((a) => a.id === id)?.id ||
      existing?.agentId ||
      state.agents.find((a) => a.enabled)?.id ||
      '',
  )
  const [key, set] = useState(existing?.id)
  const [panel, tab] = useVisitState('voice.panel', 0),
    [elapsed, tick] = useState(0),
    [auto, read] = useVisitState('voice.read', true),
    [settings, edit] = useState<Settings>()
  const [draft, write] = useVisitState('voice.draft', ''),
    [latency, delay] = useVisitState('voice.latency', existing?.simulation?.delayMs ?? 0),
    [fail, fault] = useVisitState('voice.fail', existing?.simulation?.fail ?? false)
  const [sandbox, setSandbox] = useVisitState<SandboxDraft | undefined>('voice.sandbox', () =>
    existing?.simulation?.sandbox ? emptySandbox(existing.simulation.sandbox) : undefined,
  )
  const [sandboxError, setSandboxError] = useState<Error>()
  const [working, busy] = useState(''),
    [sending, load] = useState<string>(),
    [creating, setCreating] = useState(false),
    [ending, setEnding] = useState(false),
    [requestMic, request] = useState(false)
  const [simText, inject] = useState(''),
    [error, problem] = useState('')
  const [local, stash] = useState<Session>()
  const creation = useRef<{ promise: Promise<Session>; controller: AbortController } | null>(null)
  const sample = useRef<AbortController | null>(null)
  const [attempt, saveAttempt] = useVisitState<{ config: string; id: string } | undefined>(
    'voice.create',
    undefined,
  )
  const [retry, saveRetry] = useVisitState<
    { sessionId: string; text: string; id: string; recognition?: RecognitionEvidence } | undefined
  >('voice.retry', undefined)
  const cursor = useRef(0),
    startAt = useRef(Date.now()),
    playing = useRef(''),
    viewport = useRef<HTMLDivElement>(null),
    track = useRef<HTMLDivElement>(null),
    picker = useRef<HTMLInputElement>(null)
  const requestId = useRef(0),
    active = useRef<string | undefined>(undefined),
    previous = useRef('')
  const session = state.sessions.find((s) => s.id === key) || local
  const [pausedAt, pauseAt] = useState<number>()
  const captionTop = useRef(0)
  const {
    body: captionBody,
    readingHistory,
    signalMotion,
  } = useLiveTail(session?.id, session?.messages, panel === 0 && pausedAt === undefined)
  const unread = pausedAt === undefined ? 0 : Math.max(0, (session?.messages.length ?? 0) - pausedAt)
  useVisibleSession(props.visibleSession, session?.id)
  useLayoutEffect(() => {
    pauseAt(undefined)
    captionTop.current = 0
  }, [session?.id])
  useLayoutEffect(() => {
    const log = track.current
    if (log && panel === 0) log.scrollTop = pausedAt === undefined ? log.scrollHeight : captionTop.current
  }, [session?.id, panel, pausedAt])
  const opened = session && ['active', 'human'].includes(session.status)
  const phone = mode === 'phone'
  const ringing = session?.phone?.phase === 'ringing'
  const confirming = session?.phone?.phase === 'confirming'
  const dialing = phone && !opened && dial.direction === 'outbound'
  const contact = dial.contactId.trim().toUpperCase()
  const dialIssue =
    dialing &&
    (!/^[A-Z0-9][A-Z0-9_.-]{0,39}$/.test(contact)
      ? tr('请填写模拟联系人 ID，仅使用字母、数字、点、横线或下划线')
      : !dial.purpose.trim()
        ? tr('请填写呼出目的')
        : state.sessions.some((s) => s.phone?.contactId === contact && s.phone.outcome === 'opted_out')
          ? tr('该模拟联系人已退订，请更换联系人')
          : '')
  const [sandboxVisit] = useVisitState('voice.sandboxVisit', !!sandbox)
  const simulation = sim || mode !== 'voice' || !!session?.simulation || sandboxVisit || !!sandbox
  const locked = !!opened || creating || ending || !!working
  const isolated = opened ? !!session.simulation?.sandbox : !!sandbox
  const execution = opened
    ? isolated
      ? tr('当前会话 · 沙盒')
      : tr('当前会话 · 实际调用')
    : isolated
      ? tr('下一次会话 · 沙盒')
      : tr('下一次会话 · 实际调用')
  const scope = (isolated: boolean) =>
    isolated
      ? tr('模拟业务工具和对话模型，语音识别和合成仍使用实际服务。')
      : tr('仿真在本机进行，不会拨打真实电话。请使用测试接口，已授权的外部能力仍会执行。')
  const human = session?.status === 'human'
  const respondent = state.agents.find((a) => a.id === session?.agentId)
  const current = opened ? respondent : state.agents.find((a) => a.id === agent)
  const defaultColor = useContext(CatColorContext)
  const color = mode === 'avatar' ? (agentCatColor(current?.avatar) ?? defaultColor) : defaultColor
  const model = state.models.find((m) =>
    current?.modelId ? m.id === current.modelId : m.active && m.kind === 'chat',
  )
  const asr = state.models.find((m) => m.active && m.kind === 'asr'),
    tts = state.models.find((m) => m.active && m.kind === 'tts')
  const waitingText = useWaitingReply(session)
  const waiting =
    sending !== undefined &&
    (!sending || !session?.messages.some((m) => m.role === 'user' && m.clientMessageId === sending))
  const mic = useVoice({
    state,
    session,
    delivering: waiting,
    onPartial(text, speechId, recognition) {
      if (!human)
        void action('/sessions/' + key + '/partial', {
          text,
          speechId,
          recognition,
          turnId: session?.pendingReply?.turnId ?? null,
        })
    },
    onFinal(text, speechId, echoed, recognition) {
      return send(text, true, speechId, echoed, recognition)
    },
    clientMessageId: sending,
  })
  const opening = requestMic || !!mic.opening
  const recent = session?.messages.at(-1)
  const latest = recent?.outcome ? recent : mic.latest
  const generation = waiting || !!session?.pendingReply || !!latest?.streaming
  // Rotation reflows the controls while the mobile scroller retains its
  // previous offset. Keep the active composer in view without moving focus.
  useEffect(() => {
    const container = viewport.current
    if (!container) return
    const observer = new ResizeObserver(() => {
      container.querySelector('.voice-footer:focus-within')?.scrollIntoView({ block: 'nearest' })
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    set(existing?.id)
    stash(undefined)
    startAt.current = existing?.createdAt || Date.now()
    if (existing) {
      choose(existing.agentId)
      setMode(modes.includes(existing.channel as Mode) ? (existing.channel as Mode) : 'voice')
    } else if (state.agents.find((a) => a.id === id)) choose(id!)
  }, [id])
  useEffect(() => {
    if (mode !== routeMode && !existing) {
      stopAudio()
      mic.stop()
      stash(undefined)
      set(undefined)
      setMode(routeMode)
    }
  }, [routeMode])
  useEffect(() => {
    if (!opened || ringing) return
    const clock = () => tick(Math.max(0, Date.now() - (session?.phone?.connectedAt ?? startAt.current)))
    clock()
    const timer = setInterval(clock, 1000)
    return () => clearInterval(timer)
  }, [opened, key, ringing, session?.phone?.connectedAt])
  // Stop local audio before the logout request settles. Do not interrupt a
  // server-side job or let an outstanding session receipt reopen capture.
  useLayoutEffect(() => {
    if (!leaving) return
    creation.current?.controller.abort()
    stopAudio(false)
    mic.mute()
  }, [leaving])
  useEffect(() => {
    if (!leaving && opened && requestMic) {
      request(false)
      void mic.start()
    }
  }, [opened, requestMic, key, leaving])
  useEffect(() => {
    if (!session) return
    if (active.current !== session.id) {
      active.current = session.id
      previous.current = latest && !latest.streaming ? latest.id : ''
    }
    if (latest && !latest.streaming && latest.id !== previous.current) {
      previous.current = latest.id
      if (!leaving && auto && opened && latest.role === 'assistant' && latest.id !== playing.current) {
        playing.current = latest.id
        void mic.speak(latest.text, latest.id)
      }
    }
  }, [key, session?.messages.length, latest?.id, latest?.streaming, latest?.text, opened, panel])
  useEffect(
    () => () => {
      requestId.current++
      cursor.current++
      creation.current?.controller.abort()
      sample.current?.abort()
    },
    [],
  )
  // Both the sidebar and the stage create a new visit for a channel. Seed
  // that entry before the new page mounts. Native history and session links
  // already have their own state and must never be overwritten.
  useEffect(() => {
    const from = location.hash
    function carrySettings(event: HashChangeEvent) {
      if (event.isTrusted || visit()?.previous !== from) return
      const [target, query] = location.hash.slice(1).split('?')
      const tab = new URLSearchParams(query).get('tab')
      if (target !== page || (tab && !modes.some((name) => name === tab))) return
      seedVisitState('voice.sandbox', sandbox)
      seedVisitState('voice.agent', agent)
      seedVisitState('voice.latency', latency)
      seedVisitState('voice.fail', fail)
      seedVisitState('voice.read', auto)
      seedVisitState('voice.dial', dial)
      if (!locked) seedVisitState('voice.draft', draft)
    }
    window.addEventListener('hashchange', carrySettings, true)
    return () => window.removeEventListener('hashchange', carrySettings, true)
  }, [page, sandbox, agent, latency, fail, auto, draft, locked, dial])
  function openSettings() {
    setSandboxError(undefined)
    edit({ agent, latency, fail, sandbox })
  }
  function finishSettings() {
    if (!settings) return
    try {
      if (!locked) {
        parseSandbox(settings.sandbox)
        choose(settings.agent)
        delay(settings.latency)
        fault(settings.fail)
        setSandbox(settings.sandbox)
        problem('')
      }
      edit(undefined)
    } catch (e) {
      setSandboxError(e instanceof Error ? e : Error(describe(e)))
    }
  }
  function ensure(): Promise<Session> {
    if (opened) return Promise.resolve(session!)
    if (creation.current) return creation.current.promise
    const data = {
      name: dialing ? contact : labels[mode] + '访客',
      agentId: agent,
      channel: mode,
      ...(phone && {
        phone: dialing
          ? { direction: 'outbound', purpose: dial.purpose.trim(), contactId: contact }
          : { direction: 'inbound' },
      }),
      simulation: simulation ? { delayMs: latency, fail, sandbox: parseSandbox(sandbox) } : undefined,
    }
    const config = JSON.stringify(data)
    const clientSessionId = attempt?.config === config ? attempt.id : crypto.randomUUID()
    saveAttempt({ config, id: clientSessionId })
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
    setCreating(true)
    const promise = voiceRequest('/sessions', { ...data, clientSessionId }, signal)
      .then((response) => response.json() as Promise<Session>)
      .then((s) => {
        signal.throwIfAborted()
        if (data.simulation?.sandbox && !s.simulation?.sandbox)
          throw new Error('服务端未启用沙盒，已停止发送。')
        stash(s)
        remember(s.id)
        set(s.id)
        startAt.current = s.createdAt || Date.now()
        tick(0)
        active.current = s.id
        previous.current = s.messages.at(-1)?.id ?? ''
        saveAttempt(undefined)
        return s
      })
      .finally(() => {
        if (creation.current?.controller === controller) {
          creation.current = null
          setCreating(false)
        }
      })
    creation.current = { promise, controller }
    return promise
  }
  function describe(e: unknown) {
    if (e instanceof DOMException && e.name === 'TimeoutError') return tr('连接超时，请重试')
    if (e instanceof TypeError && e.message === 'Failed to fetch') return tr('连接中断，请检查网络后重试')
    return e instanceof Error ? tr(e.message) : tr('请求失败，请重试')
  }
  async function start() {
    if (creation.current || opening || ending) return
    const token = requestId.current
    try {
      problem('')
      const s = await ensure()
      if (token === requestId.current && s.status === 'active' && !waitingForCall(s)) request(true)
    } catch (e) {
      if (token === requestId.current) problem(describe(e))
    }
  }
  async function result(action: 'answer' | 'no_answer' | 'reject') {
    if (!ringing || settling || ending || !key) return
    settle(true)
    problem('')
    try {
      await postWithDeadline('/sessions/' + key + '/call', { action })
    } catch (e) {
      problem(describe(e))
    } finally {
      settle(false)
    }
  }
  async function send(
    message: string,
    spoken = false,
    speechId?: string,
    echoed?: () => boolean,
    recognition?: RecognitionEvidence,
  ) {
    if (!message.trim() || (waiting && !spoken) || ending || ringing || dialing) return
    if (!spoken) mic.clearError()
    if (!spoken && mic.speaking) mic.silence()
    // Explicit text supersedes unconfirmed speech, but a spoken turn must never erase a typed draft.
    if (!spoken && (mic.recognizing || opening)) {
      request(false)
      mic.mute()
    }
    const n = ++cursor.current
    const token = requestId.current
    let delivery: typeof retry
    try {
      problem('')
      if (!opened) load('')
      const s = await ensure()
      if (token !== requestId.current) return
      // A receipt and its recognition belong to one unedited transcript.
      delivery =
        !spoken && retry?.sessionId === s.id && retry.text === message
          ? retry
          : { sessionId: s.id, text: message, id: speechId ?? crypto.randomUUID(), recognition }
      const clientMessageId = delivery.id
      load(clientMessageId)
      if (!spoken) {
        saveRetry(delivery)
        // A call confirmation or card action can be sent alongside a typed draft.
        write((value) => value || message)
      }
      const post = () =>
        deliver(s.id, { text: message, role: 'user', clientMessageId, recognition: delivery?.recognition })
      if (spoken) await post()
      else await mic.deliverText(s.id, clientMessageId, message, post)
      if (!spoken) {
        saveRetry((old) => (old?.id === clientMessageId ? undefined : old))
        write((value) => (value === message ? '' : value))
      }
      return true
    } catch (e) {
      if (echoed?.()) return true
      if (token !== requestId.current) return
      if (!spoken || !draft) {
        write((value) => value || message)
        if (spoken && delivery) saveRetry((old) => old || delivery)
      }
      problem(describe(e))
    } finally {
      if (n === cursor.current) load(undefined)
    }
  }
  function stopAudio(interruptReply = true) {
    requestId.current++
    cursor.current++
    sample.current?.abort()
    sample.current = null
    request(false)
    if (interruptReply && (generation || working)) mic.interrupt()
    else mic.silence()
    busy('')
    inject('')
    load(undefined)
  }
  async function end() {
    if (ending || !key) return
    setEnding(true)
    stopAudio(false)
    mic.stop()
    problem('')
    try {
      await postWithDeadline('/sessions/' + key + '/end', {})
      saveRetry(undefined)
    } catch (e) {
      problem(describe(e))
    } finally {
      setEnding(false)
    }
  }
  async function simulate(text: string, file?: Blob) {
    if (sample.current || ending || opening || creating || generation || ringing || dialing || confirming)
      return
    const n = ++requestId.current
    const controller = new AbortController()
    const { signal } = controller
    sample.current = controller
    let delivery: typeof retry
    mic.stop()
    try {
      problem('')
      busy(tr('正在准备样本'))
      const s = await ensure()
      if (n !== requestId.current) return
      let speechId: string | undefined
      let recognition: RecognitionEvidence | undefined
      if (!file && asr && tts) {
        busy(tr('合成客户语音'))
        const audio = await voiceRequest('/models/speech', { text, sessionId: s.id, modelId: tts.id }, signal)
        file = await audio.blob()
      }
      if (file) {
        if (!asr) throw new Error(tr('请先配置语音识别模型'))
        if (file.size > 10 * 1024 * 1024) throw new Error(tr('音频文件不能超过 10 MB'))
        if (n !== requestId.current) return
        busy(tr('正在识别语音'))
        const data = await new Promise<string>((resolve, reject) => {
          const r = new FileReader()
          r.onload = () => resolve(String(r.result).split(',')[1])
          r.onerror = () => reject(r.error)
          r.onabort = () => reject(signal.reason)
          signal.addEventListener('abort', () => r.abort(), { once: true })
          r.readAsDataURL(file!)
        })
        signal.throwIfAborted()
        const response = await voiceRequest(
          '/models/transcribe',
          { data, mime: file.type, sessionId: s.id, modelId: asr.id, linkTurn: true },
          signal,
        )
        const result = await response.json()
        speechId = result.speechId
        text = result.text
        recognition = normalizeRecognition(text, result.recognition)
        if (!text.trim()) throw new Error(tr('没有听清语音，请换一段录音'))
      } else {
        busy(tr('模拟增量输入'))
        for (let i = 3; i < text.length; i += 3) {
          if (n !== requestId.current) return
          inject(text.slice(0, i))
          await voiceRequest('/sessions/' + s.id + '/partial', { text: text.slice(0, i) }, signal)
          await new Promise((r) => setTimeout(r, 260))
        }
      }
      if (n !== requestId.current) return
      busy('')
      inject('')
      delivery = { sessionId: s.id, text, id: speechId ?? crypto.randomUUID(), recognition }
      load(delivery.id)
      await deliver(s.id, { text, role: 'user', clientMessageId: delivery.id, recognition })
    } catch (e) {
      if (n === requestId.current) {
        if (delivery && !draft) {
          write((old) => old || text)
          saveRetry((old) => old || delivery)
        }
        problem(describe(e))
      }
    } finally {
      if (sample.current === controller) sample.current = null
      if (n === requestId.current) {
        busy('')
        inject('')
        load(undefined)
      }
    }
  }
  const micLabel = opening ? tr('取消开启麦克风') : mic.listening ? tr('关闭麦克风') : tr('打开麦克风')
  const status =
    (creating && tr('正在连接会话')) ||
    (ending && tr('正在结束通话')) ||
    (ringing && tr('正在振铃')) ||
    (opening && (mic.opening === 'connecting' ? tr('正在连接语音服务') : tr('等待麦克风权限'))) ||
    working ||
    (mic.recognizing && tr('正在识别语音')) ||
    (mic.speaking
      ? tr('正在回答')
      : generation
        ? tr('正在处理')
        : mic.listening
          ? tr('正在聆听')
          : confirming
            ? tr('现在方便通话吗？')
            : opened
              ? tr('麦克风已关闭')
              : phone && session?.phone?.outcome
                ? phoneStatus(session, tr)
                : dialing
                  ? tr('准备呼出')
                  : session
                    ? tr('会话已结束')
                    : tr('准备就绪'))
  const statusLabel = useLiveSignal<HTMLHeadingElement>(session?.id, status, signalMotion)
  const hint =
    (ringing && tr('请选择模拟接听结果，接通前不会开启麦克风。')) ||
    (dialing && !session && tr('仅在本机仿真，接通后智能体会说明来意。')) ||
    (phone && !session && !dialing && tr('接听后由客户先说，也可以直接输入来电内容。')) ||
    mic.interim ||
    simText ||
    waitingText ||
    (opening &&
      (mic.opening === 'connecting'
        ? tr('连接就绪后即可说话')
        : tr('请允许浏览器使用麦克风，也可以取消并输入文字'))) ||
    (mic.captureError && !mic.listening && tr('可以重试开启麦克风，或直接输入文字')) ||
    (opened ? (
      (latest?.interrupted || latest?.caseInfo?.interrupted) && !mic.speaking ? (
        tr('回复已打断，对话已保留，可以继续。')
      ) : latest?.streaming ? (
        <StreamingText
          message={latest}
          fallback={mic.listening ? tr('可以开始说话了') : tr('打开麦克风或输入文字继续对话')}
        />
      ) : (
        latest?.text || (mic.listening ? tr('可以开始说话了') : tr('打开麦克风或输入文字继续对话'))
      )
    ) : session ? (
      tr('本次交互已保存到实时会话')
    ) : (
      tr('点击下方按钮，开始与智能体对话')
    ))
  return (
    <div className="voice-page" ref={viewport} inert={leaving}>
      <section className="voice-stage">
        <header>
          <div className="v-switch">
            {modes.map((m, i) => {
              const Icon = [AudioLines, Phone, MonitorPlay][i]
              return (
                <button
                  key={m}
                  disabled={locked}
                  className={m === mode ? 'active' : ''}
                  onClick={() => m !== mode && props.onSub?.(m)}
                >
                  <Icon size={15} />
                  {tr(labels[m])}
                </button>
              )
            })}
          </div>
          <button className="btn sm" onClick={openSettings}>
            <SlidersHorizontal size={15} />
            {tr('交互设置')}
          </button>
        </header>
        {phone && (
          <PhoneBar
            dial={dial}
            set={(v) => {
              configureDial(v)
              problem('')
            }}
            state={state}
            call={opened ? session : undefined}
            agent={current?.id ?? agent}
            locked={locked}
            inspect={(stage) => {
              go('voice', undefined, 'interruptions')
              seedVisitState('interruption.stage', stage)
            }}
          />
        )}
        {simulation && (
          <div className="voice-execution">
            <button className={isolated ? 'isolated' : ''} onClick={openSettings} title={scope(isolated)}>
              <FlaskConical size={14} />
              {execution}
            </button>
            {isolated && <span>{scope(true)}</span>}
            {phone && !isolated && <span>{tr('仅模拟电话，模型和工具按配置调用。')}</span>}
          </div>
        )}
        <div className="voice-center">
          <CatColorContext.Provider value={color}>
            <div className="v-person">
              <Avatar size={33} />
              <div>
                <b>{current?.name || tr('选择智能体')}</b>
                <p>{isolated ? tr('沙盒') : model?.model || tr('本地规则')}</p>
              </div>
              {opened && !ringing && (
                <span className="call-time">
                  <i className="dot" />
                  {duration(elapsed)}
                </span>
              )}
            </div>
            {effects.enabled && <IntentMeteors key={id} session={session} state={state} />}
            <SoundField
              level={mic.level}
              speaking={mic.speaking}
              active={!!opened && !ringing}
              avatar={mode === 'avatar'}
            />
          </CatColorContext.Provider>
          <div className="v-status">
            <h1 aria-live="polite" ref={statusLabel}>
              {status}
            </h1>
            <p>{hint}</p>
          </div>
          {session && <LivePrediction state={state} session={session} />}
          {(mic.error || error || dialIssue) && (
            <div className="voice-error" role="alert">
              {error || dialIssue || tr(mic.error)}
              {!error && mic.captureError && !mic.listening && !opening && opened && (
                <button
                  type="button"
                  disabled={ending || !!working || waiting}
                  onClick={() => void mic.start()}
                >
                  {tr('重试')}
                </button>
              )}
            </div>
          )}
          <div className="voice-controls">
            <button
              className="round"
              aria-label={auto ? tr('关闭自动朗读') : tr('开启自动朗读')}
              title={auto ? tr('关闭自动朗读') : tr('开启自动朗读')}
              onClick={() => {
                read(!auto)
                if (auto) mic.silence()
              }}
            >
              {auto ? <Volume2 size={21} /> : <VolumeX size={21} />}
            </button>
            {ringing ? (
              <button
                className="call-now"
                disabled={settling || ending}
                onClick={() => void result('answer')}
              >
                <Phone size={19} />
                {tr('客户接听')}
              </button>
            ) : !opened ? (
              <button
                className="call-now"
                disabled={!agent || !!working || creating || ending || !!dialIssue}
                onClick={() => void start()}
              >
                {creating ? (
                  <LoaderCircle size={21} className="mic-wait" />
                ) : phone ? (
                  <Phone size={19} />
                ) : (
                  <Mic size={21} />
                )}
                {creating
                  ? tr('正在连接会话')
                  : dialing
                    ? tr('模拟呼出')
                    : phone
                      ? tr('接听来电')
                      : session
                        ? tr('重新开始')
                        : tr('开始对话')}
              </button>
            ) : (
              <>
                <button
                  className={'round mic-btn' + (mic.listening ? ' on' : opening ? ' pending' : '')}
                  title={micLabel}
                  aria-label={micLabel}
                  disabled={ending || !!working || (waiting && !mic.listening && !opening)}
                  onClick={() => {
                    if (opening || mic.listening) {
                      request(false)
                      mic.mute()
                    } else {
                      problem('')
                      void mic.start()
                    }
                  }}
                >
                  {opening ? (
                    <LoaderCircle size={23} className="mic-wait" />
                  ) : mic.listening ? (
                    <Mic size={23} />
                  ) : (
                    <MicOff size={23} />
                  )}
                </button>
                <button
                  className="round hangup"
                  title={tr('结束通话')}
                  aria-label={tr('结束通话')}
                  disabled={ending}
                  onClick={() => void end()}
                >
                  <PhoneOff size={22} />
                </button>
              </>
            )}
            <button
              className="round"
              aria-label={tr('打断')}
              title={tr('打断')}
              disabled={creating || ending || (!generation && !mic.speaking && !working)}
              onClick={() => (working ? stopAudio() : mic.interrupt())}
            >
              <Square size={17} fill="currentColor" />
            </button>
          </div>
          {ringing ? (
            <div className="phone-reactions">
              <button
                className="btn sm"
                disabled={settling || ending}
                onClick={() => void result('no_answer')}
              >
                {tr('无人接听')}
              </button>
              <button className="btn sm" disabled={settling || ending} onClick={() => void result('reject')}>
                {tr('客户拒接')}
              </button>
              <button className="btn sm" disabled={settling || ending} onClick={() => void end()}>
                {tr('取消拨号')}
              </button>
            </div>
          ) : confirming ? (
            <div className="phone-reactions">
              {['现在方便', '现在不方便', '不要再来电'].map((text) => (
                <button
                  key={text}
                  className="btn sm"
                  disabled={ending || waiting}
                  onClick={() => void send(text)}
                >
                  {tr(text)}
                </button>
              ))}
            </div>
          ) : (
            !dialing && (
              <div className="voice-samples">
                <button
                  onClick={() => void simulate(samples[0])}
                  disabled={!!working || generation || !agent || human || opening || ending || creating}
                >
                  <Play size={14} />
                  {asr && tts ? tr('测试语音链路') : tr('模拟增量输入')}
                </button>
                <span />
                <button
                  disabled={!asr || !!working || generation || opening || ending || creating || !agent}
                  title={asr ? tr('上传音频') : tr('需要配置识别服务')}
                  onClick={() => picker.current?.click()}
                >
                  <UploadCloud size={14} />
                  {tr('导入录音')}
                </button>
                <input
                  hidden
                  type="file"
                  accept="audio/*"
                  ref={picker}
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file) void simulate('', file)
                    e.target.value = ''
                  }}
                />
              </div>
            )
          )}
        </div>
        <div className="voice-footer">
          {sim && !ringing && !dialing && !confirming && (
            <div className="scenario">
              {samples.map((text, i) => (
                <button
                  disabled={!!working || generation || human || opening || ending || creating || !agent}
                  className="btn sm"
                  key={text}
                  onClick={() => void simulate(text)}
                >
                  {[tr('查询订单'), tr('条件取消'), tr('纠正订单')][i]}
                </button>
              ))}
            </div>
          )}
          {!ringing && !dialing && (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void send(draft)
              }}
            >
              <MessageSquareText size={17} />
              <input
                value={draft}
                readOnly={waiting && (!opened || !!retry)}
                disabled={!!working}
                placeholder={tr('也可以输入文字与智能体对话')}
                onChange={(e) => {
                  if (retry) saveRetry(undefined)
                  write(e.target.value)
                }}
              />
              <button
                className="send-text"
                disabled={!draft.trim() || !agent || waiting || creating || ending || !!working}
                aria-label={tr('发送文字')}
              >
                <ArrowUp size={19} />
              </button>
            </form>
          )}
          <button className="voice-providers" onClick={() => go('models', undefined, 'audio')}>
            {tr('识别 ·')} {asr?.name || tr('浏览器')}
            <span />
            {tr('合成 ·')} {tts?.name || tr('浏览器')}
            <ArrowUpRight size={13} />
          </button>
        </div>
      </section>
      <aside className="voice-log">
        <DialogueScope session={session} user={props.user} state={state} live>
          <ButtonGroup variant="underline" className="ins-tabs">
            {[tr('实时字幕'), tr('运行状态')].map((title, i) => (
              <button
                key={i}
                aria-pressed={i === panel}
                className={i === panel ? 'chosen' : ''}
                onClick={() => tab(i)}
              >
                {tr(title)}
              </button>
            ))}
            <span className="space" />
            {key && (
              <button title={tr('查看会话')} onClick={() => go('sessions', key)}>
                <ArrowUpRight size={17} />
              </button>
            )}
          </ButtonGroup>
          {panel === 1 && session ? (
            <div className="ins-scroll">
              <IntentInfo state={state} session={session} go={go} />
              <Timeline state={state} session={session} go={go} />
            </div>
          ) : (
            <>
              {session && (
                <CurrentSignal key={session.id} state={state} session={session} inspect={() => tab(1)} />
              )}
              <div
                className="captions"
                ref={track}
                onScroll={(e) => {
                  const el = e.currentTarget
                  if (!el.clientHeight) return
                  const away = readingHistory(el)
                  captionTop.current = el.scrollTop
                  if (away !== (pausedAt !== undefined))
                    pauseAt(away ? (session?.messages.length ?? 0) : undefined)
                }}
              >
                <div ref={captionBody}>
                  {!session?.messages.length && !mic.interim && !simText && (
                    <div className="no-caption">
                      <AudioWaveform size={30} />
                      <h3>{tr('等待对话开始')}</h3>
                      <p>{tr('这里将同步展示双方的对话内容')}</p>
                    </div>
                  )}
                  {session?.messages.map((m) => (
                    <LinkedMessage
                      message={m}
                      className={'caption ' + m.role}
                      data-live-item=""
                      data-streaming={m.streaming || undefined}
                      key={m.id}
                    >
                      <b>
                        {m.role === 'user'
                          ? tr('访客')
                          : m.role === 'assistant'
                            ? respondent?.name
                            : m.role === 'operator'
                              ? tr('人工客服')
                              : tr('系统')}
                      </b>
                      <time>{stamp(m.createdAt, true)}</time> <InterruptedReply message={m} />
                      {m.text && !m.streaming && (
                        <button
                          aria-label={tr('朗读')}
                          onClick={() => void mic.speak(m.text, m.id, 'manual')}
                        >
                          <Volume2 size={14} />
                        </button>
                      )}
                      <p>
                        {m.streaming ? (
                          <StreamingText message={m} fallback="…" />
                        ) : (
                          <DialogueText message={m} fallback="…" />
                        )}
                        {m.streaming && <i className="cursor" aria-hidden="true" />}
                      </p>
                      {m.card && (
                        <ResultCard
                          card={m.card}
                          onSend={
                            opened && !working && !generation && !draft && !human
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
                      <MessageSchedule message={m.id} />
                    </LinkedMessage>
                  ))}
                  {(mic.interim || simText) && <p className="muted">{mic.interim || simText} …</p>}
                </div>
              </div>
              {pausedAt !== undefined && (
                <div className="session-bottom">
                  <button type="button" className="btn sm" onClick={() => pauseAt(undefined)}>
                    <ArrowDown size={13} />
                    {tr('回到最新')}
                    {unread > 0 && <b aria-hidden="true">{unread > 99 ? '99+' : unread}</b>}
                  </button>
                </div>
              )}
            </>
          )}
          {session && panel === 0 && <ReplayButton session={session} state={state} />}
          {session && opened ? (
            <div className="voice-actions">
              {!waitingForCall(session) && (
                <button
                  className="btn"
                  onClick={() =>
                    void postWithDeadline(
                      '/sessions/' + session.id + (human ? '/resume' : '/takeover'),
                      {},
                    ).catch(failed)
                  }
                >
                  <UserRoundCheck size={15} />
                  {human ? tr('恢复 AI') : tr('转人工')}
                </button>
              )}
              <button className="btn" onClick={() => go('trace', session.id)}>
                {tr('查看链路')}
                <ArrowUpRight size={15} />
              </button>
            </div>
          ) : (
            <div className="voice-history">
              <h3>
                <History size={16} /> {tr('最近会话')}
              </h3>
              {state.sessions
                .filter((s) => modes.includes(s.channel as Mode))
                .slice(0, 3)
                .map((s) => (
                  <button key={s.id} onClick={() => go('trace', s.id)}>
                    <span>
                      {s.simulation?.sandbox && <strong>{tr('沙盒')} · </strong>}
                      {s.name}
                    </span>
                    <time>{stamp(s.createdAt)}</time>
                    <ArrowUpRight size={14} />
                  </button>
                ))}
            </div>
          )}
        </DialogueScope>
      </aside>
      {settings && (
        <Modal title={tr('交互设置')} onClose={() => edit(undefined)}>
          <div className="form voice-settings">
            <label className="field">
              {tr('接待智能体')}
              <select
                disabled={locked}
                value={settings.agent}
                onChange={(e) => edit({ ...settings, agent: e.target.value })}
              >
                {state.agents.map((a) => (
                  <option key={a.id} disabled={!a.enabled} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <input
                type="checkbox"
                checked={auto}
                onChange={(e) => {
                  read(e.target.checked)
                  if (!e.target.checked) mic.silence()
                }}
              />{' '}
              {tr('自动朗读智能体回复')}
            </label>
            <div className="meteor-pref">
              <SignalSwitch />
              <EffectSwitch {...effects} />
              <p>{tr('识别、修正或完成意图时显示短暂的流星标签，也适用于实时会话。')}</p>
            </div>
            {simulation && (
              <>
                {!locked && (
                  <p className="muted">
                    {tr('点击“完成”应用接待智能体和仿真设置，关闭窗口将撤销此次修改。')}
                  </p>
                )}
                <SandboxPanel
                  capabilities={state.capabilities}
                  value={settings.sandbox}
                  issue={sandboxError}
                  onChange={(value) => {
                    edit({ ...settings, sandbox: value })
                    setSandboxError(undefined)
                  }}
                  disabled={locked}
                />
                <p className="muted">{scope(!!settings.sandbox)}</p>
                {opened && <p className="muted">{tr('结束当前会话后可更改执行方式。')}</p>}
                <label className="field">
                  {tr('附加执行延迟 ·')} {settings.latency} ms
                  <RangeInput
                    min={0}
                    max={10000}
                    step={100}
                    disabled={locked}
                    aria-valuetext={settings.latency + ' ms'}
                    value={settings.latency}
                    onChange={(e) => edit({ ...settings, latency: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={settings.fail}
                    disabled={locked}
                    onChange={(e) => edit({ ...settings, fail: e.target.checked })}
                  />{' '}
                  {tr('模拟业务接口故障')}
                </label>
              </>
            )}
            <p className="muted">
              {tr('麦克风开启后，音频由')}
              {asr?.name || tr('浏览器语音服务')}
              {tr('处理。建议佩戴耳机，减少扬声器回声。')}
            </p>
            {sandboxError && (
              <div className="voice-error" role="alert">
                {tr(sandboxError.message)}
              </div>
            )}
            <div className="foot">
              <button className="btn" onClick={() => go('voice', undefined, 'interruptions')}>
                {tr('打断策略')}
              </button>
              <button className="btn" onClick={() => go('models', undefined, 'audio')}>
                {tr('配置语音模型')}
              </button>
              <button className="btn primary" onClick={finishSettings}>
                {tr('完成')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
