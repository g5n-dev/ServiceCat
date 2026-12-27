import { WebSocket } from 'ws'
import { realtimeStream } from './realtimeStream.ts'
import type { DirectAudioStream } from './simPlayback.ts'

export type DirectMediaBridge = {
  callId: string
  pcm24: boolean
  windowBytes: number
  live: () => boolean
  subscribePull: (tap: (frame: Buffer) => void) => () => void
  pushAudio: (stream: DirectAudioStream) => void
  holdDirect: (hold: boolean) => void
  interrupt: () => void
}

const pullBacklogLimit = 65536
const maxChunkBytes = 65536

function validMime(mime: string, pcm24: boolean) {
  const lower = mime.toLowerCase().trim()
  if (lower === 'audio/wav' || lower === 'audio/x-wav') return true
  if (lower === 'audio/pcm;rate=24000') return pcm24
  return false
}

// High-performance full-duplex binary push & pull media channel (/api/sim/:id/media).
// Wire-compatible with DirectStreamClient (/ws/stream): zero-copy 20 ms 16 kHz pull tap
// plus credit-windowed binary push piped directly through simPlayback's flow-v1 downlink.
export function attachDirectMedia(
  socket: WebSocket,
  bridge: DirectMediaBridge,
  autoPull: boolean,
  onRelease: () => void,
) {
  let closed = false
  let held = false
  let unsubscribePull: (() => void) | undefined
  let windowBytes = bridge.windowBytes || 8192
  let pushRate = 24000
  let pushMime = bridge.pcm24 ? 'audio/pcm;rate=24000' : 'audio/wav'
  let flushing = false
  let activePush:
    | {
        pipe: ReturnType<typeof realtimeStream>
        bytes: number
        eos: boolean
      }
    | undefined

  let lastPong = Date.now()
  let nextPing = lastPong + 5000

  function sendJson(msg: Record<string, unknown>) {
    if (!closed && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(msg))
    }
  }

  function setPull(enable: boolean) {
    if (enable) {
      if (!unsubscribePull) {
        unsubscribePull = bridge.subscribePull((frame) => {
          if (!closed && socket.readyState === WebSocket.OPEN && socket.bufferedAmount <= pullBacklogLimit) {
            socket.send(frame)
          }
        })
      }
    } else if (unsubscribePull) {
      unsubscribePull()
      unsubscribePull = undefined
    }
  }

  function cancelPush() {
    const current = activePush
    activePush = undefined
    if (current) {
      current.pipe.end({ status: 'cancelled' })
    }
  }

  function openPush() {
    const pipe = realtimeStream({
      pause() {
        if (!closed) socket.pause()
      },
      resume() {
        if (!closed) socket.resume()
      },
      cancel() {},
    })
    const state = { pipe, bytes: 0, eos: false }
    activePush = state
    bridge.pushAudio({
      mime: pushMime,
      stream: pipe.reader,
      onConsumed(bytes) {
        if (windowBytes > 0) sendJson({ type: 'consumed', bytes })
      },
      onDrained(bytes, firstWriteMs) {
        if (activePush === state) activePush = undefined
        sendJson({
          type: 'drained',
          bytes,
          samples: Math.floor(bytes / 2),
          firstWriteMs,
          underruns: 0,
        })
      },
      onInterrupted(stopMs) {
        if (activePush === state) activePush = undefined
        if (!flushing) sendJson({ type: 'barge', stopMs: stopMs ?? 0 })
      },
    })
    return state
  }

  const timer = setInterval(() => {
    if (closed) return
    if (!bridge.live()) {
      close(1000)
      return
    }
    const now = Date.now()
    if (now - lastPong >= 15000 || socket.bufferedAmount > 512000) {
      close(1001)
      return
    }
    if (now >= nextPing) {
      nextPing = now + 5000
      socket.ping()
    }
  }, 1000).unref()

  function close(code = 1000) {
    if (closed) return
    closed = true
    clearInterval(timer)
    setPull(false)
    cancelPush()
    if (held) {
      held = false
      bridge.holdDirect(false)
    }
    onRelease()
    if (socket.readyState === WebSocket.OPEN) {
      const kill = setTimeout(() => socket.terminate(), 500).unref()
      socket.once('close', () => clearTimeout(kill))
      socket.close(code)
    } else if (socket.readyState !== WebSocket.CLOSED) {
      socket.terminate()
    }
  }

  socket.on('pong', () => {
    lastPong = Date.now()
  })
  socket.on('close', () => close(1000))
  socket.on('error', () => close(1011))

  socket.on('message', (raw, binary) => {
    if (closed) return
    lastPong = Date.now()
    if (!bridge.live()) {
      close(1008)
      return
    }
    if (binary) {
      if (!Buffer.isBuffer(raw) || raw.length === 0 || raw.length > maxChunkBytes) {
        sendJson({ type: 'error', code: 'invalid_frame' })
        close(1003)
        return
      }
      if (pushMime.startsWith('audio/pcm') && raw.length % 2 !== 0) {
        sendJson({ type: 'error', code: 'odd_pcm_frame' })
        close(1003)
        return
      }
      try {
        const push = activePush && !activePush.eos ? activePush : openPush()
        push.bytes += raw.length
        push.pipe.push(raw)
      } catch {
        sendJson({ type: 'error', code: 'push_backlog_exceeded' })
        close(1008)
      }
      return
    }

    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(String(raw))
      if (!msg || typeof msg !== 'object') throw new Error()
    } catch {
      sendJson({ type: 'error', code: 'invalid_json' })
      return
    }

    switch (msg.type) {
      case 'start':
      case 'config': {
        if (typeof msg.windowBytes === 'number' && Number.isInteger(msg.windowBytes)) {
          if (msg.windowBytes >= 0 && msg.windowBytes <= 65536) windowBytes = msg.windowBytes
        }
        if (typeof msg.pushRate === 'number' && msg.pushRate >= 8000 && msg.pushRate <= 48000) {
          pushRate = msg.pushRate
        }
        if (typeof msg.mime === 'string') {
          if (!validMime(msg.mime, bridge.pcm24)) {
            sendJson({ type: 'error', code: 'unsupported_mime' })
            return
          }
          pushMime = msg.mime.toLowerCase().trim()
        } else if (pushRate === 24000 && bridge.pcm24) {
          pushMime = 'audio/pcm;rate=24000'
        }
        if (typeof msg.pull === 'boolean') setPull(msg.pull)
        sendJson({
          type: 'configured',
          callId: bridge.callId,
          inRate: 16000,
          pushRate,
          mime: pushMime,
          windowBytes,
        })
        break
      }
      case 'pause':
      case 'hold':
        if (!held) {
          held = true
          bridge.holdDirect(true)
        }
        break
      case 'resume':
        if (held) {
          held = false
          bridge.holdDirect(false)
        }
        break
      case 'flush':
      case 'stop_play':
        flushing = true
        try {
          cancelPush()
          bridge.interrupt()
        } finally {
          flushing = false
        }
        socket.resume()
        sendJson({ type: 'flushed', stopMs: 0 })
        break
      case 'eos':
      case 'playEnd':
        if (activePush && !activePush.eos) {
          activePush.eos = true
          activePush.pipe.end({ status: 'completed', bytes: activePush.bytes, text: '' })
        } else {
          sendJson({ type: 'drained', bytes: 0, samples: 0, firstWriteMs: -1, underruns: 0 })
        }
        break
      case 'stop':
        close(1000)
        break
      default:
        sendJson({ type: 'error', code: 'unknown_type' })
    }
  })

  sendJson({
    type: 'ready',
    version: 1,
    callId: bridge.callId,
    inRate: 16000,
    outRate: 24000,
    pcm24: bridge.pcm24,
    windowBytes,
  })
  if (autoPull) setPull(true)
  return () => close(1000)
}
