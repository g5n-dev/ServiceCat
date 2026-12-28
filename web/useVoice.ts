import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import type { RecognitionEvidence } from '../recognition'
import { browserUpdates } from './browserTranscript'
import type { Session, State } from '../shared'
import type { PublicVoice, SpeechDecision, VoiceEstimate, VoiceMethod } from '../workspaceContracts'
import {
  speechEvidence,
  interruptionAllowed,
  interruptionFor,
  interruptionAction,
  phoneExit,
  phoneConfirmation,
  defaultInterruption,
  rms,
  SpeechGate,
  type Interruption,
  type SpeechKind,
} from '../speech'
import { rustCapture, type Capture } from './pcm'
import { action, api, apiRoot } from './ui'

type VoiceOptions = {
  method?: VoiceMethod
  early?: boolean
  state: Pick<State, 'models' | 'policy' | 'interruption'> | PublicVoice
  session?: Session
  delivering: boolean
  onPartial: Capture['partial']
  onFinal: (
    text: string,
    speechId: string,
    echoed: () => boolean,
    recognition?: RecognitionEvidence,
  ) => Promise<boolean | undefined>
  clientMessageId?: string
}

type Final = {
  text: string
  recognition?: RecognitionEvidence
  id: string
  ack?: boolean
  interrupts?: boolean
  hasDraft?: boolean
}
type Receipt = {
  id: string
  sessionId: string
  status: Session['status']
  interrupts?: boolean
  accept: () => void
}

interface Recognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: (event: { resultIndex: number; results: SpeechRecognitionResultList }) => void
  onerror: (event: { error: string }) => void
  onend: () => void
  start(): void
  abort(): void
}

function configFor({ state, session }: VoiceOptions): Interruption {
  return 'models' in state
    ? interruptionFor(state.interruption, session?.phone)
    : { ...defaultInterruption, mode: state.mode }
}

export async function voiceRequest(path: string, body: object, signal: AbortSignal) {
  const response = await fetch(apiRoot + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new Error(error?.error || '语音请求失败 · ' + response.status)
  }
  return response
}

function browserRecognition(callbacks: Capture) {
  const browser = window as Window & {
    SpeechRecognition?: new () => Recognition
    webkitSpeechRecognition?: new () => Recognition
  }
  const Recognition = browser.SpeechRecognition ?? browser.webkitSpeechRecognition
  if (!Recognition) throw new Error('浏览器不支持语音识别，请在模型接入中配置语音识别服务')
  const service = new Recognition()
  const { signal, partial, final, fail } = callbacks
  let timer: number | undefined
  let lastInterim = ''
  let lastGuard: number | undefined
  // Native recognition has no speechId. Keep the same receipt until its
  // final, even if the event also includes the next segment's first draft.
  let speechId = crypto.randomUUID()
  service.lang = 'zh-CN'
  service.continuous = true
  service.interimResults = true
  service.onresult = (event) => {
    if (signal.aborted) return
    const { complete, preview } = browserUpdates(event.results, event.resultIndex)
    if (complete.text) {
      lastInterim = ''
      lastGuard = undefined
      final(complete.text, speechId, complete.recognition)
      speechId = crypto.randomUUID()
    }
    // The same words can acquire lower scores or alternatives. Invalidate
    // earlier speculative work even when the displayed interim did not change.
    const evidence = preview.recognition
    const guard =
      evidence?.alternatives?.length || evidence?.incompleteAlternatives
        ? -1
        : (evidence?.minSegmentConfidence ?? evidence?.confidence)
    if (lastInterim !== preview.text || lastGuard !== guard) {
      lastInterim = preview.text
      lastGuard = guard
      partial(lastInterim, speechId, evidence)
    }
  }
  service.onerror = ({ error }) => {
    if (signal.aborted || error === 'no-speech') return
    const explanations: Record<string, string> = {
      'not-allowed': '麦克风权限被拒绝，请在浏览器中允许录音',
      'service-not-allowed': '浏览器语音服务不可用，请在模型接入中配置语音识别服务',
      network: '浏览器语音识别网络异常，可在模型接入中配置本机 Whisper',
      'audio-capture': '未找到可用的麦克风',
    }
    fail(explanations[error] || '浏览器语音识别失败 · ' + error)
  }
  service.onend = () => {
    if (signal.aborted) return
    if (lastInterim) {
      lastInterim = ''
      lastGuard = undefined
      partial('', speechId)
    }
    speechId = crypto.randomUUID()
    timer = window.setTimeout(() => {
      if (signal.aborted) return
      try {
        service.start()
      } catch {
        fail('浏览器语音识别已中断，请重新开启麦克风')
      }
    }, 300)
  }
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer)
      service.abort()
    },
    { once: true },
  )
  service.start()
}

type Playback = {
  controller: AbortController
  audio?: HTMLAudioElement
  utterance?: SpeechSynthesisUtterance
  paused?: boolean
  resume?: () => void
}
type PlaybackSource = 'auto' | 'manual' | 'native'
type QueuedAudio = { value: string; messageId?: string; source: PlaybackSource }

function pausePlaying(playing: Playback, active: boolean) {
  if (!!playing.paused === active || playing.controller.signal.aborted) return
  playing.paused = active
  if (!active) playing.resume?.()
  if (playing.audio) {
    const audio = playing.audio
    if (active) audio.pause()
    else
      audio.play().catch(() => {
        if (!playing.paused && playing.audio === audio) playing.controller.abort()
      })
  } else if (playing.utterance) {
    if (active) speechSynthesis.pause()
    else speechSynthesis.resume()
  }
}

async function readyToPlay(playing: Playback) {
  const signal = playing.controller.signal
  if (playing.paused && !signal.aborted) {
    await new Promise<void>((resolve) => {
      function resume() {
        signal.removeEventListener('abort', resume)
        playing.resume = undefined
        resolve()
      }
      playing.resume = resume
      signal.addEventListener('abort', resume, { once: true })
    })
  }
  signal.throwIfAborted()
}

async function playAudio(playing: Playback, url: string) {
  const { signal } = playing.controller
  signal.throwIfAborted()
  const audio = (playing.audio = new Audio(url))
  let cancel: () => void
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = () => {
        audio.pause()
        resolve()
      }
      signal.addEventListener('abort', cancel, { once: true })
      audio.onended = () => resolve()
      audio.onerror = () => reject(new Error('浏览器无法播放返回的音频'))
      audio.play().catch(() => {
        if (!playing.paused) reject(new Error('自动播放被阻止，请点击朗读按钮重试'))
      })
    })
  } finally {
    signal.removeEventListener('abort', cancel!)
    audio.onended = audio.onerror = null
    playing.audio = undefined
  }
}

async function playSegment(
  playing: Playback,
  text: string,
  modelId: string | undefined,
  sessionId: string,
  messageId?: string,
) {
  const { signal } = playing.controller
  if (modelId !== undefined) {
    const response = await voiceRequest('/models/speech', { text, sessionId, modelId, messageId }, signal)
    const data = await response.blob()
    await readyToPlay(playing)
    const url = URL.createObjectURL(data)
    try {
      await playAudio(playing, url)
    } finally {
      URL.revokeObjectURL(url)
    }
  } else {
    if (!window.speechSynthesis) throw new Error('浏览器不支持朗读，请在模型接入中配置语音合成服务')
    await readyToPlay(playing)
    signal.throwIfAborted()
    const message = (playing.utterance = new SpeechSynthesisUtterance(text))
    message.lang = 'zh-CN'
    await new Promise<void>((resolve, reject) => {
      message.onend = () => resolve()
      message.onerror = () => reject(new Error('语音播放失败，请检查系统中文语音包'))
      signal.addEventListener(
        'abort',
        () => {
          if (playing.utterance === message) {
            speechSynthesis.cancel()
            if (speechSynthesis.paused) speechSynthesis.resume()
          }
          resolve()
        },
        { once: true },
      )
      speechSynthesis.speak(message)
    })
    playing.utterance = undefined
  }
}

// Only pending receipts need a window. Once echoed, the append-only transcript
// is pinned by the IDs of the foreground message and the end of its ack run.
const receiptWindow = 32
type VoicePosition = { sessionId: string; index: number; id: string; through: number; tail: string }

function foregroundIndex(session: Session, prior: VoicePosition | undefined, acks: Set<string>) {
  const { messages } = session
  const pinned = prior?.sessionId === session.id && messages[prior.index]?.id === prior.id ? prior : undefined
  // A non-acknowledgement would end this stream on the server. Keep its
  // position even if one SSE patch batches more receipts than our window.
  if (pinned && messages[pinned.index].streaming) return pinned.index
  let i = messages.length - 1
  while (i > 0) {
    const m = messages[i]
    if (pinned && i === pinned.through && m.id === pinned.tail) return pinned.index
    if (
      m.role !== 'user' ||
      !(m.caseInfo ? m.caseInfo.backchannel : m.clientMessageId && acks.has(m.clientMessageId))
    )
      break
    i--
  }
  return i
}

export function useVoice(options: VoiceOptions) {
  const current = useRef(options)
  current.current = options
  const capture = useRef<AbortController | null>(null)
  const playback = useRef<Playback | null>(null)
  const queuedAudio = useRef<QueuedAudio[]>([])
  const realtimeMode = useRef<Interruption['mode'] | undefined>(undefined)
  const holdPlayback = useRef(false)
  const interruptedMessage = useRef<string | undefined>(undefined)
  const level = useRef(0)
  const deferred = useRef<Final[]>([])
  const inTransit = useRef<Receipt | undefined>(undefined)
  const following = useRef<Final[]>([])
  const awaitingEcho = useRef<{ id: string; deadline?: number } | undefined>(undefined)
  const [queueRevision, queueChanged] = useReducer((n: number) => n + 1, 0)
  const echoed =
    !!awaitingEcho.current &&
    !!options.session?.messages.some((m) => m.clientMessageId === awaitingEcho.current?.id)
  const [opening, setOpening] = useState<'' | 'permission' | 'connecting'>('')
  const [listening, setListening] = useState(false)
  const [recognizing, setRecognizing] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [interim, setInterim] = useState('')
  const [estimate, setEstimate] = useState<VoiceEstimate>()
  useEffect(() => {
    if (!estimate) return
    const timer = window.setTimeout(() => setEstimate(undefined), 6000)
    return () => clearTimeout(timer)
  }, [estimate])
  const method = options.method ?? 'cascade'
  const live = method !== 'cascade'
  const early = live && !!options.early
  const available =
    !live ||
    (!('models' in options.state) &&
      options.state.realtime === true &&
      (!early || options.state.earlyVoice === true) &&
      (method !== 'hybrid' || options.state.tts))
  const [error, setError] = useState('')
  const [playbackError, setPlaybackError] = useState('')
  const clearError = useCallback(() => {
    setError('')
    setPlaybackError('')
  }, [])
  const sessionId = options.session?.id
  const status = options.session?.status
  // The customer projection omits caseInfo. Keep only opaque receipt IDs for
  // recent acknowledgements and reuse the position for older confirmed ones.
  const acknowledgements = useRef(new Set<string>())
  const position = useRef<VoicePosition | undefined>(undefined)
  useLayoutEffect(
    () => () => {
      acknowledgements.current.clear()
      position.current = undefined
    },
    [sessionId],
  )
  const messages = options.session?.messages
  const index = options.session
    ? foregroundIndex(options.session, position.current, acknowledgements.current)
    : -1
  const foreground = messages?.[index]
  const latest = foreground?.role === 'assistant' ? foreground : messages?.at(-1)
  const busyGenerating = !!(options.delivering || options.session?.pendingReply || latest?.streaming)
  useLayoutEffect(() => {
    if (sessionId && messages && foreground) {
      position.current = {
        sessionId,
        index,
        id: foreground.id,
        through: messages.length - 1,
        tail: messages.at(-1)!.id,
      }
    } else position.current = undefined
  }, [sessionId, messages, index, foreground])
  const model = (kind: 'asr' | 'tts') =>
    'models' in options.state
      ? options.state.models.find((m) => m.active && m.kind === kind)
      : options.state[kind]
        ? { id: '', baseUrl: '', model: '' }
        : undefined
  const asr = model('asr')
  const tts = model('tts')

  const silence = useCallback(() => {
    const stream = current.current.session?.messages.findLast((m) => m.streaming)
    if (stream) interruptedMessage.current = stream.id
    holdPlayback.current = false
    queuedAudio.current = []
    playback.current?.controller.abort()
    playback.current = null
    setSpeaking(false)
  }, [])

  // Never let an in-flight stop target whichever turn happens to be running
  // when it reaches the server. If the input itself is still in transit,
  // resolve its receipt to the durable turn ID on the next session update.
  const stopAfterEcho = useRef<{ sessionId: string; clientMessageId: string } | undefined>(undefined)
  const requestInterrupt = useCallback(() => {
    const { session, clientMessageId } = current.current
    if (!session) return
    const turnId = session.pendingReply?.turnId ?? null
    if (!turnId && clientMessageId && !session.messages.some((m) => m.clientMessageId === clientMessageId)) {
      stopAfterEcho.current = { sessionId: session.id, clientMessageId }
      return
    }
    void action('/sessions/' + session.id + '/interrupt', { turnId })
  }, [])
  useLayoutEffect(() => {
    const stop = stopAfterEcho.current
    if (!stop) return
    if (sessionId !== stop.sessionId || status !== 'active') {
      stopAfterEcho.current = undefined
      return
    }
    const input = messages?.findLast((m) => m.role === 'user' && m.clientMessageId === stop.clientMessageId)
    if (!input && options.clientMessageId === stop.clientMessageId) return
    stopAfterEcho.current = undefined
    if (!input) return
    if (options.session?.pendingReply?.turnId === input.id) {
      void action('/sessions/' + sessionId + '/interrupt', { turnId: input.id })
    }
    if (
      latest?.role === 'assistant' &&
      (latest.turnId === input.id || (!latest.turnId && messages?.at(-2) === input))
    )
      interruptedMessage.current = latest.id
  }, [sessionId, status, messages, options.clientMessageId, options.session?.pendingReply?.turnId, latest])

  const mute = useCallback(() => {
    capture.current?.abort()
    capture.current = null
    realtimeMode.current = undefined
    deferred.current = []
    following.current = []
    awaitingEcho.current = undefined
    level.current = 0
    holdPlayback.current = false
    if (playback.current) pausePlaying(playback.current, false)
    setOpening('')
    setRecognizing(false)
    setListening(false)
    setInterim('')
    setEstimate(undefined)
  }, [])

  const stop = useCallback(() => {
    inTransit.current = undefined
    silence()
    mute()
    clearError()
  }, [mute, silence, clearError])

  // Final transcripts arrive in capture order, but concurrent HTTP requests
  // can reach the server in reverse. Release the next one as soon as this
  // user message is durable, even while the assistant is still streaming.
  const submit = useCallback(
    function submit(turn: Final, typed?: () => Promise<unknown>): Promise<unknown> | undefined {
      const { session, onFinal } = current.current
      if (!session || (!capture.current && !typed)) return typed?.()
      if (inTransit.current) {
        if (typed) throw new Error('正在处理')
        if (following.current.length >= 128) {
          mute()
          setError('网络传输积压，已暂停麦克风')
        } else following.current.push(turn)
        return
      }
      const receipts = acknowledgements.current
      if (turn.ack) {
        receipts.add(turn.id)
        if (receipts.size > receiptWindow) receipts.delete(receipts.values().next().value!)
      } else receipts.clear()
      let accepted = false
      let received: (() => void) | undefined
      const receipt: Receipt = {
        sessionId: session.id,
        status: session.status,
        id: turn.id,
        interrupts: turn.interrupts,
        accept: () => finish(true),
      }
      inTransit.current = receipt
      function finish(ok?: boolean) {
        if (receipt !== inTransit.current) return
        inTransit.current = undefined
        const live = current.current.session
        if (live?.id !== receipt.sessionId || live.status !== receipt.status) return
        if (!ok) {
          // Delivery timed out or failed without a durable echo. Never send
          // later fragments against a different order or an unknown context.
          if (turn.hasDraft && live.status === 'active') current.current.onPartial('', turn.id)
          if (capture.current) {
            mute()
            setError('连接中断，请检查网络后重试')
          }
          return
        }
        accepted = true
        received?.()
        const next = following.current.shift()
        if (next) submit(next)
      }
      if (typed) {
        // Text and microphone share a conversation. Reserve the text receipt
        // before issuing its POST, and release the composer on either echo.
        const echo = new Promise<void>((resolve) => {
          received = resolve
        })
        const http = typed().then(
          () => finish(true),
          (error) => {
            finish(false)
            throw error
          },
        )
        return Promise.race([echo, http])
      }
      void onFinal(turn.text, turn.id, () => accepted, turn.recognition).then(finish, () => finish(false))
    },
    [mute],
  )

  // Invalidate the old capture before processing an echo on a replacement
  // session or provider, even if both changes arrive in the same SSE patch.
  useLayoutEffect(() => {
    return stop
  }, [
    sessionId,
    status,
    method,
    early,
    available,
    asr?.id,
    asr?.baseUrl,
    asr?.model,
    tts?.id,
    tts?.baseUrl,
    tts?.model,
    stop,
  ])
  useLayoutEffect(() => {
    const receipt = inTransit.current
    if (
      receipt &&
      sessionId === receipt.sessionId &&
      status === receipt.status &&
      messages?.some((m) => m.role === 'user' && m.clientMessageId === receipt.id)
    )
      receipt.accept()
  }, [sessionId, status, messages])

  // Let the owner's auto-read effect claim playback first. Dispatch exactly one
  // final per idle turn, including its original ASR receipt. The HTTP request
  // can still be in flight before any streaming state arrives over SSE.
  useEffect(() => {
    const owner = capture.current
    if (echoed) awaitingEcho.current = undefined
    if (!owner || speaking || busyGenerating) return
    // A quick HTTP acknowledgement can precede the batched SSE update that
    // starts auto-read. Bound only this wait in case delivery or SSE failed.
    const echo = awaitingEcho.current
    if (echo) echo.deadline ??= performance.now() + 1000
    if (!deferred.current.length) return
    const delay = echo?.deadline ? Math.max(0, echo.deadline - performance.now()) : 0
    const timer = window.setTimeout(() => {
      const { session, delivering } = current.current
      if (
        owner.signal.aborted ||
        owner !== capture.current ||
        !session ||
        session.id !== sessionId ||
        session.status !== status ||
        playback.current ||
        delivering ||
        session.pendingReply ||
        session.messages.some((m) => m.streaming)
      )
        return
      const next = deferred.current.shift()
      if (!next) return
      awaitingEcho.current = { id: next.id }
      submit(next)
      if (deferred.current.length) queueChanged()
    }, delay)
    return () => clearTimeout(timer)
  }, [busyGenerating, speaking, sessionId, status, queueRevision, echoed, submit])

  const speak = useCallback(
    async function speak(value: string, messageId?: string, source: PlaybackSource = 'auto'): Promise<void> {
      // The server closes the interrupted stream even if only a fragment was
      // generated. Never auto-read that fragment. An explicit replay is allowed.
      if (
        source === 'auto' &&
        messageId &&
        (inTransit.current?.interrupts ||
          following.current.some((turn) => turn.interrupts) ||
          messageId === interruptedMessage.current ||
          current.current.session?.messages.findLast((m) => m.id === messageId)?.interrupted)
      )
        return
      const text = value.trim()
      if (!sessionId || !text) return
      // The realtime socket may produce a second reply while the first is
      // still playing. With interruptions off, serialize both WAV and TTS.
      const queue = queuedAudio.current
      if (source !== 'manual' && playback.current && realtimeMode.current === 'off') {
        if (
          queue.length >= 8 ||
          queue.reduce((n, item) => n + item.value.length, text.length) > 8 * 1024 * 1024
        ) {
          mute()
          setError('网络传输积压，已暂停麦克风')
        } else queue.push({ value: text, messageId, source })
        return
      }
      if (source === 'manual' || playback.current) queue.length = 0
      playback.current?.controller.abort()
      const playing = { controller: new AbortController(), paused: holdPlayback.current }
      playback.current = playing
      setSpeaking(true)
      setPlaybackError('')
      try {
        if (source === 'native') {
          await readyToPlay(playing)
          await playAudio(playing, text)
          return
        }
        const max = tts ? 4096 : 160
        for (let offset = 0; offset < text.length; offset += max) {
          if (playing.controller.signal.aborted) return
          await playSegment(playing, text.slice(offset, offset + max), tts?.id, sessionId, messageId)
        }
      } catch (reason) {
        if (!playing.controller.signal.aborted)
          setPlaybackError(reason instanceof Error ? reason.message : '朗读失败')
      } finally {
        if (playback.current === playing) {
          playback.current = null
          setSpeaking(false)
          const next = queuedAudio.current.shift()
          if (next) void speak(next.value, next.messageId, next.source)
        }
      }
    },
    [sessionId, tts?.id, mute],
  )

  const start = useCallback(async () => {
    if (capture.current) return
    if (!sessionId || status === 'paused' || status === 'ended') return setError('请先开启会话')
    if (!available || (live && status !== 'active')) return setError('当前会话无法使用此语音模式')
    if (!navigator.mediaDevices?.getUserMedia)
      return setError('请通过本机地址或 HTTPS 打开工作区以启用麦克风')
    const controller = new AbortController()
    capture.current = controller
    const { signal } = controller
    clearError()
    setOpening('permission')
    function fail(message: string) {
      if (!signal.aborted) {
        if (live) silence()
        mute()
        setError(message)
      }
    }
    // getUserMedia may stay pending indefinitely when the browser prompt is ignored.
    // Late grants are released below, even after a retry has already connected.
    const startup = window.setTimeout(() => fail('麦克风开启超时，请确认权限后重试'), 45000)
    let publishedDraft: { speechId?: string } | undefined
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(startup)
        const { session, onPartial } = current.current
        if (publishedDraft && session?.id === sessionId && session.status === 'active')
          onPartial('', publishedDraft.speechId)
      },
      { once: true },
    )
    let interrupted = false
    let serverMode: Interruption['mode'] | undefined
    let serverKind: SpeechKind | undefined
    let outstanding = false
    const mode = () => {
      const state = current.current.state
      if (!('models' in state)) return serverMode ?? state.mode
      const allow = interruptionAllowed(state.policy, current.current.session?.agentId)
      return serverMode ?? (allow ? configFor(current.current).mode : 'off')
    }
    const responding = () =>
      !!(
        playback.current ||
        current.current.session?.pendingReply ||
        current.current.session?.messages.some((m) => m.streaming)
      )
    function interrupt() {
      holdPlayback.current = false
      if (!responding()) return
      // A later final may supersede audio queued after the first interruption.
      // Stop that new playback without repeating the server-side interruption.
      silence()
      if (!interrupted && !live) {
        interrupted = true
        requestInterrupt()
      }
    }
    function hold(active: boolean) {
      holdPlayback.current = active
      if (playback.current) pausePlaying(playback.current, active)
    }
    function handleText(
      text: string,
      confirmed: boolean,
      speechId?: string,
      recognition?: RecognitionEvidence,
    ) {
      if (signal.aborted) return
      const { session, onPartial } = current.current
      if (!session || session.id !== sessionId) return
      setInterim(confirmed ? '' : text)
      setRecognizing(outstanding || (!confirmed && !!text))
      const strategy = mode()
      const hasDraft = !!publishedDraft && publishedDraft.speechId === speechId
      if (confirmed && phoneExit(session.phone, text)) {
        deferred.current = []
        following.current = []
        inTransit.current = undefined
        awaitingEcho.current = undefined
        publishedDraft = undefined
        silence()
        submit({ text, id: speechId ?? crypto.randomUUID(), hasDraft, recognition })
        return
      }
      if (
        deferred.current.length ||
        (strategy === 'off' &&
          (confirmed || responding() || current.current.delivering || session.pendingReply))
      ) {
        hold(false)
        if (confirmed) {
          if (!outstanding) interrupted = false
          publishedDraft = undefined
          if (text.trim()) {
            deferred.current.push({
              text: text.trim(),
              id: speechId ?? crypto.randomUUID(),
              hasDraft,
              recognition,
            })
            queueChanged()
          }
        }
        return
      }
      const cfg = configFor(current.current)
      const kind =
        confirmed && session.phone?.phase === 'confirming' && phoneConfirmation(text)
          ? 'normal'
          : (serverKind ?? speechEvidence(text, cfg, !confirmed))
      const action = interruptionAction(strategy, text.trim() ? kind : 'empty', confirmed)
      if (action === 'interrupt') interrupt()
      // An earlier ASR receipt cannot resume audio over a newer speech segment.
      if (strategy === 'semantic' && (action !== 'interrupt' || outstanding))
        hold(outstanding || action === 'hold')
      if (confirmed) {
        if (!outstanding) interrupted = false
        publishedDraft = undefined
        if (text.trim()) {
          submit({
            text,
            id: speechId ?? crypto.randomUUID(),
            hasDraft,
            recognition,
            ack: kind === 'backchannel' && strategy === 'semantic' && session.status === 'active',
            interrupts: action === 'interrupt',
          })
        }
      } else if (kind !== 'pending' && !inTransit.current) {
        publishedDraft = text ? { speechId } : undefined
        onPartial(text, speechId, recognition)
      }
    }
    const callbacks: Capture = {
      signal,
      estimate: setEstimate,
      realtime:
        method === 'cascade'
          ? undefined
          : {
              method,
              early,
              transcript(text, speechId, final) {
                if (signal.aborted) return
                if (!outstanding) setInterim(final ? '' : text)
                const kind = serverKind ?? speechEvidence(text, configFor(current.current), !final)
                if (interruptionAction(mode(), text.trim() ? kind : 'empty', final) === 'interrupt')
                  interrupt()
                if (outstanding && mode() === 'semantic') hold(true)
                if (final && kind === 'backchannel') {
                  const receipts = acknowledgements.current
                  receipts.add(speechId)
                  if (receipts.size > receiptWindow) receipts.delete(receipts.values().next().value!)
                }
              },
              play(audio, id) {
                if (!signal.aborted && current.current.session?.status === 'active')
                  void speak(audio, id, 'native')
              },
            },
      fail,
      decision(nextMode, kind, more = false) {
        if (live) realtimeMode.current = nextMode
        outstanding = more
        serverMode = nextMode
        serverKind = kind
      },
      partial: (text, speechId, recognition) => handleText(text, false, speechId, recognition),
      final: (text, speechId, recognition) => handleText(text, true, speechId, recognition),
      overlap(active) {
        if (signal.aborted) return
        if (live && active) setInterim('')
        if (asr || live) setRecognizing(active)
        if (!active) interrupted = false
        const action = interruptionAction(mode(), 'onset')
        if (active && action === 'interrupt') interrupt()
        else hold(active && action === 'hold')
      },
    }
    try {
      // Some output devices default to 88.2 kHz, which the Rust capture
      // service does not accept. Web Audio resamples the input stream here.
      const context = new AudioContext(asr || live ? { sampleRate: 48000 } : undefined)
      signal.addEventListener(
        'abort',
        () => {
          void context.close()
        },
        { once: true },
      )
      if (context.state === 'suspended') await context.resume()
      if (signal.aborted) return
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      })
      const release = () => stream.getTracks().forEach((track) => track.stop())
      if (signal.aborted) return release()
      signal.addEventListener('abort', release, { once: true })
      setOpening('connecting')
      stream.getAudioTracks().forEach((track) => {
        track.onended = () => fail('麦克风已断开')
      })
      const analyser = context.createAnalyser()
      analyser.fftSize = 1024
      context.createMediaStreamSource(stream).connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      let gate: ((volume: number) => void) | undefined
      if (!asr && !live) {
        if ('models' in current.current.state) browserRecognition(callbacks)
        else {
          // Keep every final in order. A newer transcript supersedes any
          // interim still waiting for a decision, even if the request started.
          let pending = Promise.resolve()
          let generation = 0
          const decide = (
            text: string,
            confirmed: boolean,
            speechId?: string,
            recognition?: RecognitionEvidence,
          ) => {
            const current = ++generation
            const obsolete = () => signal.aborted || (!confirmed && current !== generation)
            pending = pending
              .then(async () => {
                if (obsolete()) return
                const result = await api<SpeechDecision>(
                  '/sessions/' + sessionId + '/speech',
                  { text, partial: !confirmed },
                  'POST',
                  AbortSignal.any([signal, AbortSignal.timeout(5000)]),
                )
                if (obsolete()) return
                callbacks.decision?.(result.mode, result.kind)
                handleText(text, confirmed, speechId, recognition)
                // A browser decision belongs to one transcript only. The next
                // acoustic onset uses the live projection, including policy edits.
                serverMode = serverKind = undefined
              })
              .catch((reason) => {
                if (!obsolete()) fail(reason.message)
              })
          }
          browserRecognition({
            ...callbacks,
            partial: (text, speechId, recognition) => decide(text, false, speechId, recognition),
            final: (text, speechId, recognition) => decide(text, true, speechId, recognition),
          })
        }
        let active = configFor(current.current)
        const detector = new SpeechGate(active)
        gate = (volume) => {
          if ('models' in current.current.state) {
            const next = configFor(current.current)
            if (active !== next) {
              detector.configure(next)
              active = next
            }
          }
          const event = detector.sample(volume, performance.now())
          if (event === 'start') callbacks.overlap(true)
          else if (event === 'submit') callbacks.overlap(false)
        }
      } else {
        await rustCapture(context, stream, sessionId, callbacks)
      }
      if (signal.aborted) return
      const meter = window.setInterval(() => {
        analyser.getFloatTimeDomainData(samples)
        const volume = rms(samples)
        level.current = Math.min(1, volume * 7.5)
        gate?.(volume)
      }, 20)
      signal.addEventListener('abort', () => clearInterval(meter), { once: true })
      clearTimeout(startup)
      setOpening('')
      setListening(true)
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'NotAllowedError')
        fail('麦克风权限被拒绝，请允许浏览器访问麦克风')
      else if (reason instanceof DOMException && reason.name === 'NotFoundError')
        fail('未找到麦克风，请连接录音设备')
      else if (reason instanceof DOMException && reason.name === 'NotReadableError')
        fail('麦克风不可用，请检查设备是否被占用后重试')
      else fail(reason instanceof Error ? reason.message : '麦克风启动失败')
    }
  }, [
    method,
    live,
    early,
    available,
    speak,
    asr?.id,
    asr?.baseUrl,
    asr?.model,
    sessionId,
    status,
    silence,
    mute,
    clearError,
    requestInterrupt,
    submit,
  ])

  return {
    latest,
    opening,
    recognizing,
    listening,
    speaking,
    interim,
    estimate,
    error: error || playbackError,
    captureError: !!error,
    clearError,
    level,
    start,
    mute,
    stop,
    speak,
    deliverText(session: string, id: string, text: string, post: () => Promise<unknown>) {
      return session === current.current.session?.id ? submit({ id, text }, post) : post()
    },
    silence,
    interrupt() {
      silence()
      requestInterrupt()
    },
  }
}
