import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import { simCapture } from './simCapture.ts'
import { simPlayback } from './simPlayback.ts'
import type { Changes } from './store.ts'
import { speechDecision } from './speechDecision.ts'
import type { RealtimeReply } from './realtime.ts'
import { simDialogue, type CallContext } from './simDialogue.ts'
import { streamSpeech } from './model-transport.ts'

type Media = CallContext & {
  socket: WebSocket
  canPause: boolean
  counters: { rxBytes: number; txBytes: number; peakBytes: number; droppedFrames: number }
  flow: boolean
  pcm24: boolean
  fail: () => void
}
export function simMedia({
  d,
  session,
  store,
  runtime,
  gateway,
  socket,
  schedule,
  canPause,
  pcm24,
  counters,
  flow,
  fail,
}: Media) {
  const connection = new AbortController()
  const { signal } = connection
  const capture = simCapture(store.state.interruption)
  const endpoints = new Map<string, number>()
  let nextMessage = 0
  let recognition = new AbortController()
  let started: string | undefined
  const mode = () => speechDecision(store.state, session.agentId, '', true).mode
  if (flow)
    d.flow = {
      pcm24,
      windowBytes: 8192,
      targetBytes: 8192,
      adjustments: 0,
      pendingBytes: 0,
      peakBytes: 0,
      droppedFrames: 0,
      stops: 0,
      waitMs: 0,
    }
  function settings() {
    const { threshold, attackMs, endMs, sustainRatio, adaptive } = store.state.interruption
    return {
      threshold,
      attackMs,
      endMs,
      sustainRatio,
      adaptive,
      mode: mode(),
      windowBytes: 8192,
      uploadFrames: 16,
      adaptiveUpload: true,
    }
  }
  let config = settings()
  function refresh() {
    const next = settings()
    if (JSON.stringify(next) === JSON.stringify(config)) return
    config = next
    if (started) playback.resume(started)
    started = undefined
    capture.reset(store.state.interruption)
    if (flow) send({ type: 'flow', flow: config })
  }
  function event(name: string, data: Record<string, unknown>) {
    store.appendEvent(name, session.id, data)
  }
  function failure(stage: 'tts' | 'downlink' | 'realtime' | 'asr' | 'dispatch' | 'capture', turnId?: string) {
    if (signal.aborted) return
    try {
      event('voice.failed', {
        turnId,
        speechId: turnId,
        stage,
        engine: d.engine,
        provider: stage === 'realtime' ? d.provider : 'workspace',
      })
    } catch {
      console.warn('语音失败事件保存失败')
    }
    fail()
  }
  function send(data: object) {
    socket.send(JSON.stringify({ ...data, callId: d.callId }))
  }
  const playback = simPlayback({
    device: d,
    control: send,
    counters,
    audio: (chunk) =>
      new Promise<void>((resolve, reject) => socket.send(chunk, (err) => (err ? reject(err) : resolve()))),
    async synthesize(text, signal, write) {
      const model = gateway.resolve('tts')
      const { bytes } = await streamSpeech(model, text, signal, write, undefined, flow)
      return { bytes, model: model.config.model }
    },
    first(turnId, latencyMs, bytes) {
      const input = session.messages.findLast((m) => m.id === turnId && m.role === 'user')
      if (input)
        store.commitSession(
          session,
          () => {
            input.caseInfo = { ...input.caseInfo, simDownlinkMs: latencyMs }
            store.emit('sim.downlink', session.id, { turnId, latencyMs, bytes })
          },
          turnId,
          undefined,
          [input],
        )
    },
    event,
    failed: failure,
  })
  function skipCommitted() {
    while (nextMessage < session.messages.length && !session.messages[nextMessage].streaming) nextMessage++
  }
  function interrupt(stopMs?: number) {
    recognition.abort()
    recognition = new AbortController()
    skipCommitted()
    playback.interrupt(stopMs)
    // A handoff can happen mid-sentence. Keep listening and respect this live onset.
    if (started && canPause && mode() === 'semantic') playback.hold(started)
    if (session.pendingReply) runtime.interrupt(session.id)
  }
  // Subscribe to committed messages, including seat replies after a human takeover.
  function watch(change: Changes) {
    if (signal.aborted) return
    if (change.config) refresh()
    if (!change.sessions.includes(session)) return
    if (session.status !== 'active' && session.status !== 'human') return fail()
    flush()
  }
  function flush(direct?: { id: string; reply: RealtimeReply }) {
    while (nextMessage < session.messages.length) {
      const m = session.messages[nextMessage]
      if (m.streaming) break
      nextMessage++
      if ((m.role !== 'assistant' && m.role !== 'operator') || !m.text.trim()) continue
      // The operator can reply to the same input whose AI generation was interrupted.
      if (
        m.role === 'assistant' &&
        m.turnId &&
        session.messages.findLast((u) => u.id === m.turnId)?.caseInfo?.interrupted
      )
        continue
      const endpoint = m.turnId ? endpoints.get(m.turnId) : undefined
      if (m.turnId) endpoints.delete(m.turnId)
      if (direct?.id === m.id) {
        playback.enqueue({ turnId: m.turnId, text: m.text, endpoint, audio: direct.reply })
        continue
      }
      for (let offset = 0; offset < m.text.length; offset += 4096) {
        playback.enqueue({
          turnId: m.turnId,
          text: m.text.slice(offset, offset + 4096),
          endpoint: offset ? undefined : endpoint,
        })
      }
    }
  }
  store.listeners.add(watch)
  store.speechListeners.add(refresh)
  const recognize = simDialogue({
    pcm24,
    d,
    session,
    store,
    gateway,
    runtime,
    schedule,
    discardReplies() {
      skipCommitted()
      playback.discard()
    },
    resume: playback.resume,
    event,
    failure,
    flush,
    remember(id, endpoint) {
      endpoints.set(id, endpoint)
      if (endpoints.size > 8) endpoints.delete(endpoints.keys().next().value!)
    },
  })
  let chain = Promise.resolve()
  let pending = 0
  function frame(data: Buffer) {
    const now = performance.now()
    let step: ReturnType<typeof capture.accept>
    try {
      step = capture.accept(data, now)
    } catch {
      return failure('capture', started)
    }
    d.rxBytes += 640
    counters.rxBytes += 640
    if (flow && capture.count() % 4 === 0) send({ type: 'captured', frames: capture.count() })
    if (!step) return
    if (step === 'start') {
      started = randomUUID()
      event('audio.speech.started', { speechId: started, engine: 'sim' })
      const policy = mode()
      if (policy === 'semantic' && canPause) playback.hold(started)
      if (policy === 'immediate') interrupt()
      return
    }
    if (!started) return
    if (pending >= 3) return failure('asr', started)
    const id = started
    const wav = step
    started = undefined
    const current = AbortSignal.any([signal, recognition.signal])
    pending++
    chain = chain
      .then(() => recognize(wav, id, now, current))
      .catch(() => {
        if (!current.aborted)
          failure(d.engine === 'realtime' && session.status !== 'human' ? 'realtime' : 'asr', id)
      })
      .finally(() => {
        pending--
      })
  }
  return {
    frame,
    interrupt,
    begin() {
      send({ type: 'stream', ...(flow && { flow: config }) })
    },
    played: playback.played,
    consumed: playback.consumed,
    gap(dropped: number) {
      if (!d.flow) return
      d.flow.droppedFrames += dropped
      counters.droppedFrames += dropped
      if (started) playback.resume(started)
      started = undefined
      capture.reset(store.state.interruption, true)
    },
    barge(id: string, stopMs?: number) {
      if (!playback.current(id)) return playback.lateStop(id, stopMs)
      if (mode() === 'immediate') interrupt(stopMs)
      else playback.stopCurrent(stopMs)
    },
    live: () => capture.live() && playback.live() && ['active', 'human'].includes(session.status),
    close() {
      store.listeners.delete(watch)
      store.speechListeners.delete(refresh)
      connection.abort()
      playback.close()
    },
  }
}
