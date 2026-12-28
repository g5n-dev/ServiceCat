import { randomUUID } from 'node:crypto'
import { speechDecision } from './speechDecision.ts'
import { interruptionFor, phoneStage } from '../speech.ts'
import { WebSocketServer, WebSocket } from 'ws'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Request } from 'express'
import { mayUse } from './access.ts'
import { voiceQueue } from './voiceQueue.ts'
import { transcribeWithEvidence } from './model-transport.ts'
import type { createApp } from './app.ts'
import { guestVoiceOptions } from './guestVoiceConfig.ts'
import { guestRealtime } from './guestRealtime.ts'
import { activeVoiceModel } from './voicePolicy.ts'
import { estimateIntent } from './intentPreview.ts'
import { uncertainRecognition } from '../recognition.ts'

// The Rust gate returns mono PCM16 at 16 kHz with a canonical WAV header.
const wavBytes = (seconds: number) => 44 + 2 * 16000 * seconds
const endpointHeader = 'x-servicecat-endpoints'

export function mountVoice(server: Server, service: Awaited<ReturnType<typeof createApp>>) {
  const schedule = voiceQueue()
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16384, perMessageDeflate: false })
  const mediaWss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false })
  const active = new Set<() => void>()
  const microphones = new Set<object>()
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
    const method = url.searchParams.get('method') ?? 'cascade'
    const early = url.searchParams.get('early') === '1'
    const live = method === 'hybrid' || method === 'native'
    const guest = live ? guestVoiceOptions() : undefined
    const customer = user?.role === 'customer'
    if (
      !user ||
      user.role === 'agent' ||
      !s ||
      s.channel === 'sim' ||
      !mayUse(user, s) ||
      s.phone?.phase === 'ringing' ||
      (method !== 'cascade' && !live) ||
      url.searchParams.getAll('method').length > 1 ||
      (url.searchParams.has('early') && (!live || !early || url.searchParams.getAll('early').length !== 1)) ||
      (customer && microphones.has(s)) ||
      (live
        ? !guest ||
          !customer ||
          !url.pathname.includes('/api/client/voice/') ||
          url.searchParams.get('turns') !== '1' ||
          s.status !== 'active' ||
          !['voice', 'chat'].includes(s.channel) ||
          (early && !guest.early) ||
          (method === 'hybrid' && !activeVoiceModel(store.state, 'tts'))
        : !model) ||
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
      if (customer) microphones.add(s)
      if (live) workspace.guestVoice.microphones.set(s.id, finish)
      const endpoint = !live && model ? new URL(model.baseUrl) : undefined
      const local =
        endpoint &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) &&
        model!.model.startsWith('whisper-')
      const preview = live ? early : !!local
      const destination = local ? endpoint.protocol + '//' + endpoint.port : ''
      const upstream = new WebSocket(
        'ws://127.0.0.1:' +
          Number(process.env.SERVICECAT_VOICE_PORT || 4321) +
          '/stream?rate=' +
          rate +
          '&preview=' +
          preview,
        {
          headers: { [endpointHeader]: '1' },
          maxPayload: wavBytes(60),
          perMessageDeflate: false,
          handshakeTimeout: 4000,
        },
      )
      let endpoints = false
      upstream.on('upgrade', (response) => {
        endpoints = response.headers[endpointHeader] === '1'
      })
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
      const profile = () => interruptionFor(store.state.interruption, s!.phone)
      let config = profile()
      function log(type: string, data: Record<string, unknown> = {}) {
        if (controller.signal.aborted) return false
        if (!check()) {
          finish()
          return false
        }
        try {
          store.appendEvent(type, s!.id, data)
          return true
        } catch {
          // Database errors are not ASR errors. Close only this microphone,
          // without attempting another audit write through the failed store.
          fail('语音记录保存失败，请稍后重新开启麦克风')
          return false
        }
      }
      function send(type: string, text = '', speechId?: string, extra?: object) {
        if (browser.readyState !== WebSocket.OPEN) return
        // Cap the return path as well as the upstream PCM buffer.
        if (browser.bufferedAmount > 256000) return finish()
        const { mode, kind } = speechDecision(store.state, s!.agentId, text, type === 'partial', config)
        browser.send(
          JSON.stringify({ type, text, mode, kind, speechId: linkTurns ? speechId : undefined, ...extra }),
        )
      }
      function fail(message = '实时语音服务暂不可用') {
        if (!controller.signal.aborted) {
          send('error', message)
          finish()
        }
      }
      function check() {
        if (
          controller.signal.aborted ||
          browser.readyState !== WebSocket.OPEN ||
          auth.identify(req)?.id !== user!.id ||
          !mayUse(user!, s)
        )
          return false
        if (guest) {
          const enabled = guestVoiceOptions()
          return (
            s!.status === 'active' &&
            guest.provider === enabled?.provider &&
            (!early || enabled.early) &&
            (method !== 'hybrid' || activeVoiceModel(store.state, 'tts')) &&
            store.state.agents.some((a) => a.id === s!.agentId && a.enabled)
          )
        }
        return (
          ['active', 'human'].includes(s!.status) &&
          store.state.models.some(
            (m) => m.active && m.id === model!.id && m.baseUrl === model!.baseUrl && m.model === model!.model,
          )
        )
      }
      const realtime =
        live && guest
          ? guestRealtime({
              session: s,
              store,
              guestVoice: workspace.guestVoice,
              customerId: user.id,
              provider: guest.provider,
              method,
              early,
              check,
              send,
              fail,
            })
          : undefined
      function revalidate() {
        if (!check()) finish()
      }
      if (realtime) store.listeners.add(revalidate)
      // Allow one outstanding configuration packet. A rapid sequence of
      // edits coalesces to the last committed setting, with no stale ACKs.
      let pending: typeof config | undefined
      let pendingStage: ReturnType<typeof phoneStage>
      function refresh() {
        if (controller.signal.aborted || pending || upstream.readyState !== WebSocket.OPEN) return
        const next = profile()
        if (ready && config === next) return
        pending = next
        pendingStage = phoneStage(s!.phone)
        configDeadline = performance.now() + 4000
        const { threshold, attackMs, endMs, adaptive, sustainRatio, noiseMultiplier, noiseCeiling } = pending
        upstream.send(
          JSON.stringify({
            threshold,
            attackMs,
            endMs,
            adaptive,
            sustainRatio,
            noiseMultiplier,
            noiseCeiling,
          }),
          (error) => {
            if (error) fail()
          },
        )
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
        if (customer) microphones.delete(s!)
        if (live) workspace!.guestVoice.microphones.delete(s!.id)
        store.listeners.delete(revalidate)
        realtime?.close()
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
      upstream.on('close', (code) =>
        fail(code === 1009 && endpoints ? '连续讲话过长，本段未提交。请重新开启麦克风并分句说。' : undefined),
      )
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
            const saved = log('audio.configured', {
              rate,
              engine: 'rust',
              attackMs: config.attackMs,
              endMs: config.endMs,
              threshold: config.threshold,
              adaptive: config.adaptive,
              noiseMultiplier: config.noiseMultiplier ?? 2.8,
              noiseCeiling: config.noiseCeiling ?? 0.09,
              phoneStage: pendingStage,
              sustainRatio: config.sustainRatio,
              mode: config.mode,
            })
            if (!saved) return
            if (!ready) {
              lastAudio = performance.now()
              nextPing = lastAudio + 5000
              ready = true
              send('ready', '', undefined, realtime ? { method, early } : undefined)
            }
            refresh()
          }
          if (type === 'preview') previewPacket = true
          if (type === 'start') {
            speculative?.abort()
            segmentId = randomUUID()
            if (log('audio.speech.started', { engine: 'rust', speechId: segmentId })) {
              if (realtime) realtime.begin(segmentId)
              send('start', '', realtime ? segmentId : undefined)
            }
          }
          return
        }
        const partial = previewPacket
        previewPacket = false
        // An older gate may cut a valid sentence in two at 20 s. It cannot
        // distinguish that cut from a true endpoint at exactly the same byte.
        if (!endpoints && !partial && (raw as Buffer).byteLength >= wavBytes(20))
          return fail('当前语音服务无法确认长句结束，本段未提交。请更新语音服务或分句说。')
        if (partial && (queued || speculative)) return
        const speechId = segmentId ?? randomUUID()
        segmentId = partial ? speechId : undefined
        const wav = raw as Buffer
        if (realtime) return realtime.accept(speechId, wav, !partial)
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
              const saved = log(partial ? 'asr.preview' : 'asr.completed', {
                speechId,
                model: model!.model,
                bytes: bytes.byteLength,
                queueMs: Math.round(start - received),
                latencyMs: Math.round(performance.now() - start),
              })
              if (saved)
                send(partial ? 'partial' : 'final', text, speechId, {
                  recognition,
                  ...(customer &&
                    partial &&
                    (!recognition ||
                      !uncertainRecognition(
                        recognition,
                        store.state.agents.find((a) => a.id === s!.agentId)?.clarification?.minConfidence,
                      )) && { estimate: estimateIntent(store.state, s!, text) }),
                })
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
