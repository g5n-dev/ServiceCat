import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import { SpeechGate } from '../speech.ts'
import type { SimDevice } from '../sim.ts'
import type { Session } from '../shared.ts'
import type { openStore, Changes } from './store.ts'
import type { createRuntime } from './runtime.ts'
import { pcmWave, type createGateway } from './gateway.ts'
import type { voiceQueue } from './voiceQueue.ts'
import { speechDecision } from './speechDecision.ts'
import { realtimeTurn } from './realtime.ts'
import { arbitrate, type RealtimeReply } from './simArbitration.ts'
import { streamSpeech, transcribe } from './model-transport.ts'

type Media = {
  d: SimDevice
  session: Session
  store: ReturnType<typeof openStore>
  runtime: ReturnType<typeof createRuntime>
  gateway: ReturnType<typeof createGateway>
  socket: WebSocket
  schedule: ReturnType<typeof voiceQueue>
  canPause: boolean
  fail: () => void
}
type Clip = { audio?: RealtimeReply; text: string; turnId?: string; endpoint?: number }

export function simMedia({ d, session, store, runtime, gateway, socket, schedule, canPause, fail }: Media) {
  const connection = new AbortController()
  const { signal } = connection
  const gate = new SpeechGate(store.state.interruption)
  const endpoints = new Map<string, number>()
  const queue: Clip[] = []
  let playing:
    { id: string; turnId?: string; abort: AbortController; deadline: number; finished: boolean } | undefined
  let nextMessage = 0
  let recognition = new AbortController()
  let held: string | undefined
  function hold(speechId: string) {
    if (!canPause) return
    if (!held && playing) send({ type: 'hold', clipId: playing.id })
    held = speechId
  }
  function resume(speechId: string) {
    if (held !== speechId) return
    held = undefined
    if (playing) send({ type: 'resume', clipId: playing.id })
    else void pump()
  }
  function event(name: string, data: Record<string, unknown>) {
    store.emit(name, session.id, data)
    store.save()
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
  async function pump() {
    if (playing || held || signal.aborted) return
    const item = queue.shift()
    if (!item) return
    const clipId = randomUUID()
    const abort = new AbortController()
    const { turnId, text, endpoint } = item
    playing = { id: clipId, abort, turnId, deadline: Date.now() + 120000, finished: false }
    let writing = false
    try {
      const start = performance.now()
      let first = true
      async function write(data: Uint8Array, mime: string, deadline: AbortSignal) {
        deadline.throwIfAborted()
        writing = true
        if (first) {
          send({ type: 'play', clipId, mime })
          if (held) send({ type: 'hold', clipId })
        }
        for (let offset = 0; offset < data.length; offset += 16384) {
          const chunk = data.subarray(offset, offset + 16384)
          // Await one network write before pulling another block from the provider.
          await new Promise<void>((resolve, reject) => {
            const cancel = () => reject(deadline.reason)
            deadline.addEventListener('abort', cancel, { once: true })
            socket.send(chunk, (err) => {
              deadline.removeEventListener('abort', cancel)
              if (err) reject(err)
              else resolve()
            })
          })
          deadline.throwIfAborted()
          d.txBytes += chunk.byteLength
          if (first) {
            first = false
            const input = session.messages.findLast((m) => m.id === turnId && m.role === 'user')
            if (endpoint !== undefined && input) {
              const latencyMs = Math.round(performance.now() - endpoint)
              store.commitSession(
                session,
                () => {
                  input.caseInfo = { ...input.caseInfo, simDownlinkMs: latencyMs }
                  store.emit('sim.downlink', session.id, { turnId, latencyMs, bytes: chunk.byteLength })
                },
                turnId,
                undefined,
                [input],
              )
            }
          }
        }
        writing = false
      }
      let bytes: number
      if (item.audio) {
        bytes = item.audio.audio.length
        await write(item.audio.audio, item.audio.mime, abort.signal)
      } else {
        const model = gateway.resolve('tts')
        const result = await streamSpeech(model, text, abort.signal, write)
        bytes = result.bytes
        abort.signal.throwIfAborted()
        event('tts.completed', {
          turnId,
          model: model.config.model,
          bytes,
          latencyMs: Math.round(performance.now() - start),
        })
      }
      abort.signal.throwIfAborted()
      playing.finished = true
      send({ type: 'playEnd', clipId, bytes })
    } catch {
      if (!abort.signal.aborted) failure(writing || item.audio ? 'downlink' : 'tts', turnId)
    }
  }
  function cancel() {
    // The store coalesces notifications. A committed reply may still be waiting
    // for its first callback when a newer utterance supersedes it.
    while (nextMessage < session.messages.length && !session.messages[nextMessage].streaming) nextMessage++
    queue.length = 0
    if (!playing) return
    playing.abort.abort()
    send({ type: 'stop', clipId: playing.id })
    event('sim.interrupted', { turnId: playing.turnId })
    playing = undefined
  }
  // Subscribe to committed messages, including seat replies after a human takeover.
  function watch(change: Changes) {
    if (signal.aborted || !change.sessions.includes(session)) return
    if (session.status !== 'active' && session.status !== 'human') return fail()
    flush()
  }
  function flush(direct?: { id: string; reply: RealtimeReply }) {
    while (nextMessage < session.messages.length) {
      const m = session.messages[nextMessage]
      if (m.streaming) break
      nextMessage++
      if ((m.role !== 'assistant' && m.role !== 'operator') || !m.text.trim()) continue
      if (m.turnId && session.messages.findLast((u) => u.id === m.turnId)?.caseInfo?.interrupted) continue
      const endpoint = m.turnId ? endpoints.get(m.turnId) : undefined
      if (m.turnId) endpoints.delete(m.turnId)
      if (direct?.id === m.id) {
        if (queue.some((x) => x.audio) || queue.length >= 8) return failure('downlink', m.turnId)
        queue.push({ turnId: m.turnId, text: m.text, endpoint, audio: direct.reply })
        continue
      }
      for (let offset = 0; offset < m.text.length; offset += 4096) {
        if (queue.length >= 8) return failure('downlink', m.turnId)
        queue.push({
          turnId: m.turnId,
          text: m.text.slice(offset, offset + 4096),
          endpoint: offset ? undefined : endpoint,
        })
      }
    }
    void pump()
  }
  store.listeners.add(watch)
  async function recognize(
    wav: Buffer<ArrayBuffer>,
    speechId: string,
    endpoint: number,
    signal: AbortSignal,
  ) {
    const choice = await arbitrate({
      device: d,
      state: store.state,
      session,
      signal,
      realtime: (requestSignal, context) => realtimeTurn(wav, requestSignal, d.provider, context),
      recognize: async () => {
        signal.throwIfAborted()
        const model = gateway.resolve('asr')
        const url = new URL(model.config.baseUrl)
        const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
        let text = ''
        await schedule(local ? url.protocol + '//' + url.port : '', false, signal, async () => {
          const start = performance.now()
          text = (await transcribe(model, wav, 'audio/wav', signal)).trim()
          signal.throwIfAborted()
          if (text.length > 12000) throw new Error('transcript too long')
          event('asr.completed', {
            speechId,
            model: model.config.model,
            bytes: wav.length,
            queueMs: Math.round(start - endpoint),
            latencyMs: Math.round(performance.now() - start),
          })
        })
        return text
      },
    })
    const { text } = choice
    if (signal.aborted || !['active', 'human'].includes(session.status)) return
    if (!text) return resume(speechId)
    const human = session.status === 'human'
    const engine = human ? 'cascade' : choice.engine
    event('voice.arbitrated', {
      turnId: speechId,
      speechId,
      engine,
      mode: d.engine,
      provider: engine === 'realtime' ? d.provider : 'workspace',
      reason: human ? 'human' : choice.reason,
    })
    if (choice.reason === 'timeout' || choice.reason === 'unavailable') {
      event('voice.failed', {
        turnId: speechId,
        speechId,
        stage: 'realtime',
        engine: d.engine,
        provider: d.provider,
        reason: choice.reason,
      })
    }
    const decision = speechDecision(store.state, session.agentId, text, false)
    if (decision.mode !== 'off' && decision.kind !== 'backchannel') cancel()
    resume(speechId)
    endpoints.set(speechId, endpoint)
    if (endpoints.size > 8) endpoints.delete(endpoints.keys().next().value!)
    if (human || choice.engine === 'realtime') {
      const reply = !human && choice.engine === 'realtime' ? choice.reply : undefined
      const answerId = randomUUID()
      const latency = Math.round(performance.now() - endpoint)
      store.commitSession(
        session,
        () => {
          session.messages.push({
            id: speechId,
            clientMessageId: speechId,
            turnId: speechId,
            createdAt: Date.now(),
            role: 'user',
            text,
            ...(reply && { caseInfo: { latency } }),
          })
          session.updatedAt = Date.now()
          if (reply) {
            store.emit('message.received', session.id, { messageId: speechId, turnId: speechId })
            session.messages.push({
              id: answerId,
              turnId: speechId,
              createdAt: Date.now(),
              role: 'assistant',
              text: reply.text,
              model: d.provider + ' Realtime',
            })
            session.latencyMs = latency
            store.emit('response.generated', session.id, {
              turnId: speechId,
              messageId: answerId,
              durationMs: latency,
            })
          } else {
            session.unread = (session.unread || 0) + 1
            store.emit('message.user', session.id, { messageId: speechId, turnId: speechId })
          }
        },
        speechId,
      )
      if (reply) flush({ id: answerId, reply })
    } else {
      // Preserve ASR order but let runtime interrupt a slow generation when permitted.
      const result = runtime.send(session.id, text, [], { id: speechId, clientMessageId: speechId })
      if (decision.mode === 'off') await result
      else
        void result.catch(() => {
          failure('dispatch', speechId)
        })
    }
  }

  let chain = Promise.resolve()
  let pending = 0
  let started: string | undefined
  let frames: Buffer[] = []
  let lastFrame = performance.now(),
    credit = 2000
  const lead = Math.ceil(store.state.interruption.attackMs / 20) + 10
  function frame(data: Buffer) {
    const now = performance.now()
    credit = Math.min(2000, credit + now - lastFrame) - 20
    if (data.length !== 640 || credit < 0 || frames.length >= 1100) return failure('capture', started)
    lastFrame = now
    d.rxBytes += 640
    let energy = 0
    for (let i = 0; i < 640; i += 2) energy += data.readInt16LE(i) ** 2
    const step = gate.sample(Math.sqrt(energy / 320) / 32768, d.rxBytes / 32)
    frames.push(data)
    if (step === 'start') {
      started = randomUUID()
      event('audio.speech.started', { speechId: started, engine: 'sim' })
      const mode = speechDecision(store.state, session.agentId, '', true).mode
      if (mode === 'semantic') hold(started)
      if (mode === 'immediate') {
        held = undefined
        recognition.abort()
        recognition = new AbortController()
        cancel()
        if (session.pendingReply) runtime.interrupt(session.id)
      }
    }
    if (!started && frames.length > lead) frames.shift()
    if (step !== 'submit' || !started) return
    if (pending >= 3) return failure('asr', started)
    const id = started
    const wav = pcmWave(frames.length * 640)
    frames.forEach((chunk, i) => chunk.copy(wav, 44 + i * 640))
    started = undefined
    frames = []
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
    played(id: string) {
      if (playing?.id !== id || !playing.finished) return
      playing = undefined
      void pump()
    },
    live: () =>
      performance.now() - lastFrame < 10000 &&
      (!playing || Date.now() < playing.deadline) &&
      ['active', 'human'].includes(session.status),
    close() {
      store.listeners.delete(watch)
      connection.abort()
      playing?.abort.abort()
      queue.length = 0
    },
  }
}
