import { randomUUID } from 'node:crypto'
import { speechDecision } from './speechDecision.ts'
import { WebSocketServer, WebSocket } from 'ws'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Request } from 'express'
import { mayUse } from './access.ts'
import { voiceQueue } from './voiceQueue.ts'
import type { RecognitionEvidence } from '../recognition.ts'
import { transcribeWithEvidence } from './model-transport.ts'
import type { createApp } from './app.ts'

export function mountVoice(server: Server, service: Awaited<ReturnType<typeof createApp>>) {
  const schedule = voiceQueue()
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16384, perMessageDeflate: false })
  const mediaWss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false })
  const active = new Set<() => void>()
  const totalSeats = () => wss.clients.size + mediaWss.clients.size
  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(request.url || '/', 'http://localhost')
    const directMedia = /^(?:\/t\/([a-z0-9-]+))?\/api\/sim\/([a-z0-9-]+)\/media$/.exec(url.pathname)
    if (directMedia) {
      const workspace =
        directMedia[1] === 'default' ? undefined : service.resolveTenant(directMedia[1] || 'default')
      const connectMedia = workspace?.sim.authorizeMedia(directMedia[2], request.headers.authorization)
      if (!connectMedia || request.headers.origin || url.search || totalSeats() >= 64) {
        socket.destroy()
        return
      }
      return mediaWss.handleUpgrade(request, socket, head, (ws) =>
        connectMedia(ws, request.headers['x-servicecat-pull'] === '1'),
      )
    }
    const device = /^(?:\/t\/([a-z0-9-]+))?\/api\/sim\/([a-z0-9-]+)\/stream$/.exec(url.pathname)
    if (device) {
      const workspace = device[1] === 'default' ? undefined : service.resolveTenant(device[1] || 'default')
      const connect = workspace?.sim.authorize(device[2], request.headers.authorization)
      if (!connect || request.headers.origin || url.search || totalSeats() >= 64) {
        socket.destroy()
        return
      }
      return wss.handleUpgrade(request, socket, head, (socket) =>
        connect(
          socket,
          schedule,
          request.headers['x-servicecat-media'] === 'flow-v1',
          request.headers['x-servicecat-audio'] === 'pcm24-v1',
          request.headers['x-servicecat-handoff'] === 'v1',
          request.headers['x-servicecat-resume'],
        ),
      )
    }
    const match = /^(?:\/t\/([a-z0-9-]+))?\/api\/(?:client\/)?voice\/([a-z0-9-]+)$/i.exec(url.pathname)
    if (!match) {
      if (!process.argv.includes('--dev')) socket.destroy()
      return
    }
    const workspace = match[1] === 'default' ? undefined : service.resolveTenant(match[1] || 'default')
    if (!workspace) {
      socket.destroy()
      return
    }
    const { auth, gateway, store } = workspace
    const req = request as Request
    req.originalUrl = req.url
    const user = auth.identify(req)
    const s = store.getSession(match[2])
    const rate = Number(url.searchParams.get('rate'))
    const model = store.state.models.find((m) => m.kind === 'asr' && m.active)
    if (
      !user ||
      user.role === 'agent' ||
      !s ||
      s.channel === 'sim' ||
      !mayUse(user, s) ||
      !model ||
      !['active', 'human'].includes(s.status) ||
      ![8000, 16000, 24000, 32000, 44100, 48000, 96000].includes(rate) ||
      !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '') ||
      req.headers.origin !== 'http://' + req.headers.host ||
      wss.clients.size >= 64 ||
      totalSeats() >= 64
    ) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (browser) => {
      const endpoint = new URL(model.baseUrl)
      const preview =
        ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) && model.model.startsWith('whisper-')
      const destination = preview ? endpoint.protocol + '//' + endpoint.port : ''
      const upstream = new WebSocket(
        'ws://127.0.0.1:' +
          Number(process.env.SERVICECAT_VOICE_PORT || 4321) +
          '/stream?rate=' +
          rate +
          '&preview=' +
          preview,
        { maxPayload: 1000000, perMessageDeflate: false, handshakeTimeout: 4000 },
      )
      const controller = new AbortController()
      const linkTurns = url.searchParams.get('turns') === '1'
      let segmentId: string | undefined
      let previewPacket = false,
        queuedBytes = 0,
        queued = 0,
        ready = false
      let chain = Promise.resolve()
      let configDeadline = Infinity
      let lastAudio = performance.now()
      let nextPing = lastAudio + 5000
      let browserAlive = true,
        engineAlive = true
      let speculative: AbortController | undefined
      let config = store.state.interruption
      function log(type: string, data: Record<string, unknown> = {}) {
        if (!check()) return
        // Audio diagnostics never modify the conversation. A rejected write
        // must roll back its provisional trace and close only this voice link.
        try {
          store.appendEvent(type, s!.id, data)
        } catch {
          fail()
        }
      }
      function send(type: string, text = '', speechId?: string, recognition?: RecognitionEvidence) {
        if (browser.readyState !== WebSocket.OPEN) return
        // Cap the return path as well as the upstream PCM buffer.
        if (browser.bufferedAmount > 256000) return finish()
        const { mode, kind } = speechDecision(store.state, s!.agentId, text, type === 'partial', config)
        browser.send(
          JSON.stringify({ type, text, mode, kind, speechId: linkTurns ? speechId : undefined, recognition }),
        )
      }
      function fail(message = '实时语音服务暂不可用') {
        if (!controller.signal.aborted) {
          send('error', message)
          finish()
        }
      }
      function check() {
        return (
          auth.identify(req)?.id === user!.id &&
          ['active', 'human'].includes(s!.status) &&
          store.state.models.some(
            (m) => m.active && m.id === model!.id && m.baseUrl === model!.baseUrl && m.model === model!.model,
          )
        )
      }
      // Allow one outstanding configuration packet. A rapid sequence of
      // edits coalesces to the last committed setting, with no stale ACKs.
      let pending: typeof config | undefined
      function refresh() {
        if (controller.signal.aborted || pending || upstream.readyState !== WebSocket.OPEN) return
        if (ready && config === store.state.interruption) return
        pending = store.state.interruption
        configDeadline = performance.now() + 4000
        const { threshold, attackMs, endMs, adaptive, sustainRatio } = pending
        upstream.send(JSON.stringify({ threshold, attackMs, endMs, adaptive, sustainRatio }), (error) => {
          if (error) fail()
        })
      }
      store.speechListeners.add(refresh)
      const timer = setInterval(() => {
        if (!check()) return finish()
        const now = performance.now()
        // The HTTP upgrade timeout does not cover an engine that accepts the
        // socket but stops acknowledging initial or updated configuration.
        if (now >= configDeadline || now - lastAudio >= 20000) return fail()
        if (!ready || now < nextPing) return
        if (!browserAlive || !engineAlive) return fail()
        nextPing = now + 5000
        browserAlive = engineAlive = false
        browser.ping()
        upstream.ping()
      }, 250)
      browser.on('pong', () => {
        browserAlive = true
      })
      upstream.on('pong', () => {
        engineAlive = true
      })
      active.add(finish)
      const unsubscribe = auth.onRevoke(user.id, finish)
      function finish() {
        if (controller.signal.aborted) return
        active.delete(finish)
        controller.abort()
        unsubscribe()
        clearInterval(timer)
        store.speechListeners.delete(refresh)
        upstream.terminate()
        if (browser.readyState !== WebSocket.CLOSED) {
          // Give a healthy browser a chance to receive the error. A stalled
          // peer must not occupy one of the 64 seats throughout ws's 30s close.
          const deadline = setTimeout(() => browser.terminate(), 1000).unref()
          browser.once('close', () => clearTimeout(deadline))
          browser.close()
        }
      }
      browser.on('close', finish)
      browser.on('error', finish)
      upstream.on('open', refresh)
      upstream.on('error', () => fail())
      upstream.on('close', () => fail())
      browser.on('message', (data, binary) => {
        if (controller.signal.aborted) return
        if (!ready || !binary || upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount > 256000)
          return fail()
        lastAudio = performance.now()
        upstream.send(data)
      })
      upstream.on('message', (raw, binary) => {
        if (controller.signal.aborted || !check()) return finish()
        if (!binary) {
          const type = String(raw)
          if (type === 'configured' && pending) {
            configDeadline = Infinity
            config = pending
            pending = undefined
            if (!ready) {
              lastAudio = performance.now()
              nextPing = lastAudio + 5000
              ready = true
              send('ready')
            }
            log('audio.configured', {
              rate,
              engine: 'rust',
              attackMs: config.attackMs,
              endMs: config.endMs,
              threshold: config.threshold,
              sustainRatio: config.sustainRatio,
              mode: config.mode,
            })
            refresh()
          }
          if (type === 'preview') previewPacket = true
          if (type === 'start') {
            speculative?.abort()
            segmentId = randomUUID()
            send('start')
            log('audio.speech.started', { engine: 'rust', speechId: segmentId })
          }
          return
        }
        const partial = previewPacket
        previewPacket = false
        if (partial && (queued || speculative)) return
        const speechId = segmentId ?? randomUUID()
        segmentId = partial ? speechId : undefined
        const wav = raw as Buffer
        const received = performance.now()
        async function recognize(signal: AbortSignal) {
          try {
            await schedule(destination, partial, signal, async () => {
              if (!check()) return finish()
              const start = performance.now()
              const bytes = new Uint8Array(wav)
              const { text, recognition } = await transcribeWithEvidence(
                gateway.resolve('asr'),
                bytes,
                'audio/wav',
                signal,
              )
              if (signal.aborted || !check()) return
              // The message endpoint accepts at most 12,000 characters.
              if (text.length > 12000) throw new Error('transcript too long')
              log(partial ? 'asr.preview' : 'asr.completed', {
                speechId,
                model: model!.model,
                bytes: bytes.byteLength,
                queueMs: Math.round(start - received),
                latencyMs: Math.round(performance.now() - start),
              })
              send(partial ? 'partial' : 'final', text, speechId, recognition)
            })
          } catch {
            if (!signal.aborted && !partial) {
              log('asr.failed', { speechId })
              fail()
            }
          }
        }
        if (partial) {
          // A preview becomes invalid at the endpoint. Never put it in the
          // final-turn chain: a hung HTTP preview must not stall the utterance.
          const current = (speculative = new AbortController())
          void recognize(AbortSignal.any([controller.signal, current.signal])).finally(() => {
            if (speculative === current) speculative = undefined
          })
          return
        }
        speculative?.abort()
        speculative = undefined
        // Bound both the number of short utterances and retained WAV memory.
        if (queued >= 24 || queuedBytes + wav.byteLength > 2 * 1024 * 1024) {
          log('asr.overloaded', { queued, queuedBytes })
          return fail('语音识别积压，请稍后重新开启麦克风')
        }
        queued++
        queuedBytes += wav.byteLength
        chain = chain
          .then(() => recognize(controller.signal))
          .finally(() => {
            queued--
            queuedBytes -= wav.byteLength
          })
      })
    })
  }
  server.on('upgrade', upgrade)
  return () => {
    server.off('upgrade', upgrade)
    for (const finish of active) finish()
    for (const client of wss.clients) client.terminate()
    for (const client of mediaWss.clients) client.terminate()
    wss.close()
    mediaWss.close()
  }
}
