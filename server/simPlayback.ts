import { randomUUID } from 'node:crypto'
import { createDownlink, type Downlink } from '../sdk/media-flow/index.ts'
import type { SimDevice } from '../sim.ts'
import type { RealtimeReply } from './realtime.ts'

export type DirectAudioStream = {
  mime: string
  stream: {
    cancel(): void
    pump(signal: AbortSignal, write: (part: Buffer) => Promise<void>): Promise<number>
  }
  onConsumed?: (bytes: number) => void
  onDrained?: (bytes: number, firstWriteMs: number) => void
  onInterrupted?: (stopMs?: number) => void
}

type Clip = {
  audio?: RealtimeReply | DirectAudioStream
  text: string
  turnId?: string
  endpoint?: number
}
type Active = {
  id: string
  turnId?: string
  abort: AbortController
  deadline: number
  finished: boolean
  flow: Downlink
  started: boolean
  firstChunkMs: number
  onDrained?: (bytes: number, firstWriteMs: number) => void
  onInterrupted?: (stopMs?: number) => void
}
type Output = {
  counters: { txBytes: number; peakBytes: number }
  device: SimDevice
  audio: (chunk: Uint8Array) => Promise<void>
  control: (msg: object) => void
  deviceSpeak?: () => boolean
  synthesize: (
    text: string,
    signal: AbortSignal,
    write: (data: Uint8Array, mime: string, deadline: AbortSignal) => Promise<void>,
  ) => Promise<{ bytes: number; model: string; modelId: string; provider: string; voice?: string }>
  first: (turnId: string, ms: number, bytes: number) => void
  event: (type: string, data: Record<string, unknown>) => void
  failed: (stage: 'tts' | 'downlink', turnId?: string) => void
}

// Only this module owns playout order. A clip's ACKs never release another
// clip's credit, even when interruption and the last write race one another.
export function simPlayback({
  device: d,
  counters,
  audio,
  control,
  deviceSpeak,
  synthesize,
  first,
  event,
  failed,
}: Output) {
  // Capture the negotiated startup policy once. Live telemetry is overwritten
  // by each ACK and must never become the next clip's initial credit.
  const initialBytes = d.flow?.targetBytes
  const queue: Clip[] = []
  let active: Active | undefined
  let interruptedClip: Pick<Active, 'id' | 'turnId'> | undefined
  // At most three pending recognitions plus the segment still being captured.
  // Each owns its pause until its own decision, gap or cancellation.
  const holds = new Set<string>()
  let closed = false
  function update(flow: Downlink) {
    if (!d.flow) return
    const s = flow.stats()
    d.flow.targetBytes = s.targetBytes
    d.flow.ackMs = s.ackMs
    d.flow.adjustments = s.adjustments
    d.flow.pendingBytes = s.sentBytes - s.consumedBytes
    counters.peakBytes = Math.max(counters.peakBytes, d.flow.pendingBytes)
    d.flow.peakBytes = Math.max(d.flow.peakBytes, s.peakBytes)
  }
  function finish(clip: Active, interrupted: boolean, localMs?: number, publish = event) {
    active = undefined
    // Put stop on the wire before provider cancellation or synchronous storage.
    // An unavailable socket must still cancel the writer and its credit wait.
    try {
      if (interrupted && clip.started) {
        if (localMs === undefined) interruptedClip = { id: clip.id, turnId: clip.turnId }
        control({ type: 'stop', clipId: clip.id })
      }
    } finally {
      clip.abort.abort()
    }
    const stats = clip.flow.stats()
    const data = { turnId: clip.turnId, clipId: clip.id, bytes: stats.sentBytes }
    if (d.flow) {
      d.flow.pendingBytes = 0
      d.flow.waitMs += Math.round(stats.waitMs)
      if (interrupted) d.flow.stops++
      if (localMs !== undefined) d.flow.stopMs = localMs
      Object.assign(data, {
        initialBytes,
        peakBytes: stats.peakBytes,
        targetBytes: stats.targetBytes,
        adjustments: stats.adjustments,
        ackMs: stats.ackMs,
        uploadTarget: d.flow.uploadTarget,
        consumedBytes: stats.consumedBytes,
        waitMs: Math.round(stats.waitMs),
        stopMs: localMs,
      })
    }
    if (interrupted) {
      publish('sim.interrupted', data)
      clip.onInterrupted?.(localMs)
    } else {
      if (d.flow) publish('sim.delivery', data)
      clip.onDrained?.(stats.sentBytes, clip.firstChunkMs)
    }
  }
  async function pump() {
    if (closed || active || holds.size) return
    const item = queue.shift()
    if (!item) return
    const { turnId, endpoint } = item
    const id = randomUUID(),
      abort = new AbortController()
    const flow = createDownlink({
      windowBytes: d.flow?.windowBytes ?? 0,
      initialBytes,
      adaptive: !!d.flow,
      signal: abort.signal,
      stallMs: 30000,
      async write(chunk) {
        update(flow)
        await audio(chunk)
        abort.signal.throwIfAborted()
        counters.txBytes += chunk.byteLength
        d.txBytes += chunk.byteLength
        if (firstWrite) {
          firstWrite = false
          if (endpoint !== undefined && turnId)
            first(turnId, Math.round(performance.now() - endpoint), chunk.byteLength)
        }
      },
    })
    update(flow)
    const directCallbacks =
      item.audio && 'stream' in item.audio && ('onDrained' in item.audio || 'onConsumed' in item.audio)
        ? (item.audio as DirectAudioStream)
        : undefined
    const clip: Active = {
      id,
      turnId,
      abort,
      deadline: Date.now() + 120000,
      finished: false,
      flow,
      started: false,
      firstChunkMs: -1,
      onDrained: directCallbacks?.onDrained,
      onInterrupted: directCallbacks?.onInterrupted,
    }
    active = clip
    let writing = false,
      firstWrite = true
    const start = performance.now()
    async function write(data: Uint8Array, mime: string, deadline: AbortSignal) {
      abort.signal.throwIfAborted()
      deadline.throwIfAborted()
      writing = true
      if (!clip.started) {
        clip.started = true
        control({ type: 'play', clipId: id, mime })
        if (holds.size) control({ type: 'hold', clipId: id })
      }
      await flow.send(data, deadline)
      if (clip.firstChunkMs < 0) clip.firstChunkMs = Math.round(performance.now() - start)
      writing = false
    }
    try {
      let bytes: number
      if (item.audio) {
        const reply = item.audio
        if ('stream' in reply) {
          let streamed = 0
          const onConsumed = directCallbacks?.onConsumed
          bytes = await reply.stream.pump(abort.signal, async (part) => {
            await write(part, reply.mime, abort.signal)
            streamed += part.length
            onConsumed?.(streamed)
          })
        } else if ('audio' in reply) {
          bytes = reply.audio.length
          await write(reply.audio, reply.mime, abort.signal)
        } else {
          bytes = reply.bytes
          for (const part of reply.parts) await write(part, reply.mime, abort.signal)
        }
      } else if (deviceSpeak?.() && item.text.trim().length > 0 && item.text.length <= 4000) {
        clip.started = true
        clip.finished = true
        clip.firstChunkMs = Math.round(performance.now() - start)
        control({ type: 'speak', clipId: id, text: item.text })
        if (holds.size) control({ type: 'hold', clipId: id })
        if (endpoint !== undefined && turnId) first(turnId, Math.round(performance.now() - endpoint), 0)
        event('tts.completed', {
          turnId,
          model: 'device-tts',
          modelId: 'device-tts',
          provider: 'device',
          bytes: 0,
          latencyMs: clip.firstChunkMs,
        })
        return
      } else {
        const result = await synthesize(item.text, abort.signal, write)
        abort.signal.throwIfAborted()
        bytes = result.bytes
        event('tts.completed', {
          turnId,
          model: result.model,
          modelId: result.modelId,
          provider: result.provider,
          voice: result.voice,
          bytes,
          latencyMs: Math.round(performance.now() - start),
        })
      }
      abort.signal.throwIfAborted()
      clip.finished = true
      control({ type: 'playEnd', clipId: id, bytes })
    } catch {
      if (!abort.signal.aborted) failed(writing || item.audio ? 'downlink' : 'tts', turnId)
    }
  }
  function release(item: Clip) {
    if (item.audio && 'stream' in item.audio) item.audio.stream.cancel()
  }
  function clearQueue() {
    for (const item of queue) release(item)
    queue.length = 0
  }
  function discard(localMs?: number, publish = event) {
    try {
      if (active) finish(active, true, localMs, publish)
    } finally {
      clearQueue()
    }
  }
  return {
    // Leave room for up to 12,000 characters of committed text.
    canQueuePhrase: () => !closed && queue.length < 5,
    enqueue(item: Clip) {
      if (closed) return release(item)
      if (queue.length >= 8 || (item.audio && queue.some((x) => x.audio))) {
        release(item)
        return failed('downlink', item.turnId)
      }
      queue.push(item)
      void pump()
    },
    hold(key: string) {
      if (!holds.size && active) {
        active.flow.hold(true)
        if (active.started) control({ type: 'hold', clipId: active.id })
      }
      holds.add(key)
    },
    resume(key: string) {
      if (!holds.delete(key) || holds.size) return
      if (active) {
        if (active.started) control({ type: 'resume', clipId: active.id })
        active.flow.hold(false)
      } else void pump()
    },
    discard,
    // Late provider refusal can arrive while a phrase is still playing.
    // Stop just that turn. Another turn may own the active device clip.
    cancelTurn(turnId: string) {
      for (let i = queue.length - 1; i >= 0; i--)
        if (queue[i].turnId === turnId) release(queue.splice(i, 1)[0])
      if (active?.turnId === turnId) finish(active, true)
      void pump()
    },
    interrupt(localMs?: number, publish = event) {
      holds.clear()
      discard(localMs, publish)
    },
    lateStop(id: string, stopMs?: number) {
      if (interruptedClip?.id !== id || !d.flow || stopMs === undefined) return
      const { turnId } = interruptedClip
      interruptedClip = undefined
      d.flow.stopMs = stopMs
      event('sim.local_stop', { turnId, clipId: id, stopMs })
    },
    stopCurrent(stopMs?: number) {
      if (active) finish(active, true, stopMs)
      void pump()
    },
    busy: () => !!active || queue.length > 0,
    current: (id: string) => active?.id === id,
    consumed(id: string, bytes: number) {
      if (!active || id !== active.id) return true
      if (!active.flow.consumed(bytes)) return false
      update(active.flow)
      return true
    },
    played(id: string) {
      if (!active || id !== active.id) return true
      if (d.flow) {
        const stats = active.flow.stats()
        if (!active.finished || stats.sentBytes !== stats.consumedBytes) return false
      }
      if (!active.finished) return true
      finish(active, false)
      void pump()
      return true
    },
    live: () => !active || Date.now() < active.deadline,
    close() {
      closed = true
      active?.abort.abort()
      active = undefined
      holds.clear()
      clearQueue()
    },
  }
}
