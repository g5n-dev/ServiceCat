import { randomUUID } from 'node:crypto'
import { simCapture } from './simCapture.ts'
import { simPlayback } from './simPlayback.ts'
import type { Changes, Observation } from './store.ts'
import { speechDecision } from './speechDecision.ts'
import type { RealtimeReply } from './realtime.ts'
import { simDialogue, type CallContext } from './simDialogue.ts'
import { streamSpeech } from './model-transport.ts'

type Media = CallContext & {
  socket: { send(data: string | Uint8Array, callback?: (error?: Error) => void): void }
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
  // The cursor stops at the first streaming draft. Only that draft may
  // enqueue a prefix, and only its exact suffix may follow at commit.
  let spoken: { id: string; prefix: string } | undefined
  let recognition = new AbortController()
  let started: string | undefined
  let uplink: ReturnType<typeof recognize.open>
  let preview: ReturnType<typeof recognize.preview>
  let operator: ReturnType<typeof recognize.operator>
  let previewAt = 0
  function resetUplink() {
    previewAt = 0
    operator = undefined
    preview?.close()
    preview = undefined
    uplink?.cancel()
    uplink = undefined
  }
  const mode = () => speechDecision(store.state, session.agentId, '', true).mode
  if (flow)
    d.flow = {
      pcm24,
      windowBytes: 8192,
      targetBytes: d.initialBytes ?? 2048,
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
    resetUplink()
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
      const { id: modelId, model: name, voice, provider } = model.config
      return { bytes, model: name, modelId, voice, provider }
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
    while (nextMessage < session.messages.length && !session.messages[nextMessage].streaming) {
      if (session.messages[nextMessage++].id === spoken?.id) spoken = undefined
    }
  }
  function interrupt(stopMs?: number, onset?: Observation) {
    const observations = onset && [onset]
    playback.interrupt(stopMs, observations && ((type, data) => observations.push({ type, data })))
    if (uplink || preview) {
      resetUplink()
      capture.reset(store.state.interruption, true)
      started = undefined
    }
    recognition.abort()
    recognition = new AbortController()
    if (started && !onset) operator = recognize.operator(recognition.signal)
    skipCommitted()
    if (observations) store.appendEvents(session.id, observations)
    // A handoff can happen mid-sentence. Keep listening and respect this live onset.
    if (started && canPause && mode() === 'semantic') playback.hold(started)
    if (session.pendingReply) runtime.interrupt(session.id, undefined, 'media')
  }
  // Subscribe to committed messages, including seat replies after a human takeover.
  function watch(change: Changes) {
    if (signal.aborted) return
    if (change.config) refresh()
    if (!change.sessions.includes(session)) return
    if (session.status !== 'active' && session.status !== 'human') return fail()
    flush()
  }
  function flush(direct?: { id: string; reply?: RealtimeReply }) {
    while (nextMessage < session.messages.length) {
      const m = session.messages[nextMessage]
      if (m.streaming) break
      nextMessage++
      const prefix = spoken?.id === m.id ? spoken.prefix : ''
      if (prefix) spoken = undefined
      if ((m.role !== 'assistant' && m.role !== 'operator') || !m.text.trim()) continue
      // The operator can reply to the same input whose AI generation was interrupted.
      if (
        m.role === 'assistant' &&
        m.turnId &&
        session.messages.findLast((u) => u.id === m.turnId)?.caseInfo?.interrupted
      ) {
        if (prefix) playback.cancelTurn(m.turnId)
        continue
      }
      const endpoint = m.turnId ? endpoints.get(m.turnId) : undefined
      if (m.turnId) endpoints.delete(m.turnId)
      if (direct?.id === m.id) {
        if (direct.reply) playback.enqueue({ turnId: m.turnId, text: m.text, endpoint, audio: direct.reply })
        continue
      }
      if (prefix && !m.text.startsWith(prefix)) continue
      const text = prefix ? m.text.slice(prefix.length).trimStart() : m.text
      for (let offset = 0; offset < text.length; offset += 4096) {
        playback.enqueue({
          turnId: m.turnId,
          text: text.slice(offset, offset + 4096),
          endpoint: offset ? undefined : endpoint,
        })
      }
    }
  }
  function voicePhrase(id: string, turnId: string, phrase: string) {
    if (signal.aborted || session.status !== 'active' || session.pendingReply?.turnId !== turnId) return false
    flush()
    const draft = session.messages[nextMessage]
    if (!playback.canQueuePhrase() || (spoken && spoken.id !== id)) return false
    const prefix = (spoken?.prefix ?? '') + phrase
    if (
      !draft?.streaming ||
      draft.id !== id ||
      draft.role !== 'assistant' ||
      draft.turnId !== turnId ||
      draft.text !== prefix
    )
      return false
    spoken = { id, prefix }
    const endpoint = endpoints.get(turnId)
    endpoints.delete(turnId)
    playback.enqueue({ turnId, text: phrase, endpoint })
    return true
  }
  let wake: (() => void) | undefined
  if (flow && d.computeWindows) {
    Object.assign(voicePhrase, {
      progressive: {
        windows: d.computeWindows,
        idle: () => !signal.aborted && !playback.busy(),
        onDrain(fn: () => void) {
          wake = fn
          return () => {
            if (wake === fn) wake = undefined
          }
        },
      },
    })
  }
  store.listeners.add(watch)
  store.speechListeners.add(refresh)
  const recognize = simDialogue({
    connection: signal,
    voicePhrase: flow && process.env.SERVICECAT_SIM_PHRASES === '1' ? voicePhrase : undefined,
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
    playLive(turnId, audio) {
      const endpoint = endpoints.get(turnId)
      endpoints.delete(turnId)
      playback.enqueue({ turnId, text: '', endpoint, audio })
    },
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
    if (!step) {
      if (previewAt && capture.count() === previewAt && started)
        preview = recognize.preview(capture.snapshot, started, recognition.signal)
      return
    }
    if (step === 'start') {
      started = randomUUID()
      const onset = { type: 'audio.speech.started', data: { speechId: started, engine: 'sim' } }
      const policy = mode()
      if (policy === 'immediate') interrupt(undefined, onset)
      else {
        if (policy === 'semantic' && canPause) playback.hold(started)
        event(onset.type, onset.data)
      }
      operator = recognize.operator(recognition.signal)
      if (!pending && !operator) {
        uplink = recognize.open(recognition.signal, policy !== 'semantic' || !playback.busy())
        if (uplink) capture.forward(uplink.push)
        else if (recognize.previewFrames) previewAt = capture.count() + recognize.previewFrames
      }
      return
    }
    if (!started) return
    if (pending >= 3) return failure('asr', started)
    const candidate = preview
    const pipeline = operator ?? candidate?.pipeline
    operator = undefined
    candidate?.finish()
    preview = undefined
    previewAt = 0
    const id = started
    const input = step === 'streamed' ? uplink : step
    uplink = undefined
    if (!input) return failure('capture', id)
    if (!Buffer.isBuffer(input)) input.finish()
    started = undefined
    const current = AbortSignal.any([signal, recognition.signal])
    pending++
    chain = chain
      .then(() => recognize(input, id, now, current, pipeline))
      .catch(() => {
        if (!current.aborted)
          failure(d.engine === 'realtime' && session.status !== 'human' ? 'realtime' : 'asr', id)
      })
      .finally(() => {
        pending--
        candidate?.close()
      })
  }
  return {
    frame,
    interrupt,
    begin() {
      send({ type: 'stream', ...(flow && { flow: config }) })
    },
    played(id: string) {
      // A provider failure may have committed before batched listeners run.
      // Observe it before an ACK can release the next queued phrase.
      if (spoken) flush()
      const ok = playback.played(id)
      if (ok && !playback.busy()) wake?.()
      return ok
    },
    consumed: playback.consumed,
    gap(dropped: number) {
      if (!d.flow) return
      d.flow.droppedFrames += dropped
      counters.droppedFrames += dropped
      if (started) playback.resume(started)
      started = undefined
      resetUplink()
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
      resetUplink()
      connection.abort()
      playback.close()
    },
  }
}
