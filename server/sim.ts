import { randomUUID, timingSafeEqual } from 'node:crypto'
import { leaseClient } from './simLease.ts'
import { simCommands, type ControlPeer } from './simCommands.ts'
import { simControl } from './simControl.ts'
import { WebSocket } from 'ws'
import { report, loadBindings, type Binding } from './simProtocol.ts'
import { voicePlan, type SimDevice } from '../sim.ts'
import type { Session } from '../shared.ts'
import type { openStore } from './store.ts'
import type { createRuntime } from './runtime.ts'
import type { createGateway } from './gateway.ts'
import type { voiceQueue } from './voiceQueue.ts'
import { realtimeConfigured } from './realtime.ts'
import { defaultWindows } from './voiceWindow.ts'
import { simMedia } from './simMedia.ts'
import { attachDirectMedia } from './simDirect.ts'
import { activeVoiceModel, canSimTakeover } from './voicePolicy.ts'

type Peer = ControlPeer & {
  config: Binding
  claiming?: WebSocket
  media?: ReturnType<typeof simMedia>
  closeDirect?: () => void
}

export function createSim(
  tenant: string,
  store: ReturnType<typeof openStore>,
  gateway: ReturnType<typeof createGateway>,
  runtime: ReturnType<typeof createRuntime>,
  open: (deviceId: string, agentId: string, brief?: Session['brief']) => Session,
) {
  const registry = leaseClient(tenant)
  // The old session cannot keep dispatching after restart. An opt-in gateway
  // can attach the existing physical call to a new, human-only session.
  let closed = false
  for (const s of store.state.sessions) {
    if (s.channel !== 'sim' || s.status === 'ended') continue
    runtime.interrupt(
      s.id,
      () => {
        s.status = 'ended'
        s.updatedAt = Date.now()
        store.emit('session.end', s.id, { operator: 'SIM', reason: 'restart' })
      },
      'recovered',
    )
  }
  const peers = new Map<string, Peer>()
  const counters = { rxBytes: 0, txBytes: 0, droppedFrames: 0, peakBytes: 0 }
  function traffic() {
    let calls = 0,
      flowCalls = 0,
      pendingBytes = 0
    for (const { device: d } of peers.values()) {
      if (d.status !== 'connected') continue
      calls++
      if (d.flow) {
        flowCalls++
        pendingBytes += d.flow.pendingBytes
      }
    }
    const point = { ...counters, calls, flowCalls, pendingBytes }
    counters.rxBytes = counters.txBytes = counters.droppedFrames = 0
    counters.peakBytes = 0
    for (const { device } of peers.values())
      counters.peakBytes = Math.max(counters.peakBytes, device.flow?.pendingBytes ?? 0)
    return point
  }
  const progressive = process.env.SERVICECAT_SIM_PROGRESSIVE !== '0'
  for (const config of loadBindings(tenant)) {
    const { id, agentId } = config
    if (config.handoff && !registry) throw Error('跨节点通话恢复需要配置 SIM 租约服务')
    peers.set(id, {
      config,
      device: {
        id,
        agentId,
        autoAnswer: config.autoAnswer,
        preferDeviceTts: config.preferDeviceTts,
        engine: config.engine,
        realtimeRouting: config.realtimeRouting,
        allowedEngines: config.allowedEngines ?? [config.engine],
        arbitrationMs: config.arbitrationMs,
        hybridBudgetMs: config.hybridBudgetMs,
        initialBytes: progressive ? (config.initialBytes ?? 2048) : 8192,
        computeWindows:
          progressive && process.env.SERVICECAT_SIM_PHRASES === '1'
            ? (config.computeWindows ?? defaultWindows)
            : undefined,
        greetings: config.greetings,
        historyLimit: config.historyLimit,
        provider: config.provider,
        observerProvider: config.observerProvider,
        ready: false,
        status: 'offline',
        canDial: !!config.allowDial.length,
        rxBytes: 0,
        txBytes: 0,
      },
    })
  }
  const ready = () =>
    canSimTakeover(store.state) ||
    (activeVoiceModel(store.state, 'asr') && [...peers.values()].some((p) => p.device.deviceTts))
  function available(d: SimDevice) {
    const { primary, greetingCandidate } = voicePlan(d)
    if (!store.state.agents.some((a) => a.id === d.agentId && a.enabled)) return false
    const hasTts = activeVoiceModel(store.state, 'tts') || !!d.deviceTts
    if (primary === 'cascade')
      return (
        activeVoiceModel(store.state, 'asr') &&
        hasTts &&
        (!greetingCandidate ||
          d.hybridBudgetMs === 0 ||
          d.greetings?.length === 0 ||
          realtimeConfigured(d.provider))
      )
    return realtimeConfigured(d.provider) && ((d.realtimeRouting ?? 'direct') === 'direct' || hasTts)
  }
  const execute = simCommands<Peer>(
    available,
    (type, data) => store.commitConfig(() => store.emit(type, '', data)),
    hangup,
    (peer, text) => peer.media?.speak(text),
  )
  const router = simControl({
    state: store.state,
    peers,
    ready,
    available,
    execute,
    online: (peer) =>
      peer.socket?.readyState === WebSocket.OPEN && !peer.dispatching && (!peer.lease || peer.lease.valid()),
    busy: (peer) => !!peer.claiming || !!peer.dispatching,
    canDial: (peer, number) => peer.config.allowDial.includes(number),
    audit: (data) => store.commitConfig(() => store.emit('sim.configure', '', data)),
  })
  function finish(peer: Peer, reason: string) {
    const d = peer.device
    peer.closeDirect?.()
    delete peer.closeDirect
    const media = peer.media
    peer.media = undefined
    media?.close()
    if (!d.sessionId || !media) return
    const session = store.getSession(d.sessionId)
    if (!session) return
    const data = {
      deviceId: d.id,
      callId: d.callId,
      reason,
      ...(d.flow && { flow: { ...d.flow } }),
      rxBytes: d.rxBytes,
      txBytes: d.txBytes,
      durationMs: Date.now() - d.startedAt!,
    }
    if (session.status === 'ended') {
      store.emit('sim.ended', session.id, data)
      store.save()
      return
    }
    runtime.interrupt(
      session.id,
      () => {
        session.status = 'ended'
        session.updatedAt = Date.now()
        store.emit('sim.ended', session.id, data)
        store.emit('session.end', session.id, { operator: 'SIM' })
      },
      reason === 'media' ? 'media' : 'end',
    )
  }
  function hangup(peer: Peer, reason: string) {
    const d = peer.device
    if (!d.callId || d.status === 'ending') return
    d.status = 'ending'
    peer.deadline = Date.now() + 5000
    if (peer.lease && !peer.lease.valid()) return peer.end?.('lease')
    peer.socket?.send(JSON.stringify({ type: 'hangup', callId: d.callId }))
    try {
      finish(peer, reason)
    } catch {
      peer.end?.('storage')
      console.warn('SIM 通话结束记录保存失败')
    }
  }

  function authorize(id: string, bearer: string | undefined) {
    const peer = peers.get(id)
    if (closed || !peer || peer.socket || peer.claiming || !bearer) return
    const expected = Buffer.from('Bearer ' + peer.config.token)
    const input = Buffer.from(bearer)
    if (expected.length !== input.length || !timingSafeEqual(expected, input)) return
    return async (
      socket: WebSocket,
      schedule: ReturnType<typeof voiceQueue>,
      flow = false,
      pcm24 = false,
      recover = false,
      ticket?: string | string[],
    ) => {
      if (peer.socket || peer.claiming || closed) return socket.terminate()
      const handoff = recover && peer.config.handoff && !!registry && ready()
      if (ticket !== undefined && (!handoff || typeof ticket !== 'string' || !/^[a-f0-9]{64}$/.test(ticket)))
        return socket.terminate()
      const leaseLost = () => {
        if (peer.socket === socket) peer.end?.('lease')
      }
      if (registry) {
        peer.claiming = socket
        socket.pause()
        socket.on('error', () => socket.terminate())
        try {
          const grant = await registry(id, leaseLost, ticket)
          if (closed || socket.readyState !== WebSocket.OPEN) {
            void grant.close(false)
            return socket.terminate()
          }
          peer.lease = grant
        } catch {
          return socket.terminate()
        } finally {
          delete peer.claiming
        }
      }
      const lease = peer.lease
      const live = () => peer.socket === socket && (!lease || lease.valid())

      peer.socket = socket
      const d = peer.device
      function reset(status: 'idle' | 'offline') {
        d.status = status
        if (status === 'offline') delete d.deviceTts
        if (d.sessionId) d.lastSessionId = d.sessionId
        delete d.sessionId
        delete d.callId
        delete d.startedAt
        delete d.flow
        delete peer!.brief
        d.rxBytes = d.txBytes = 0
        peer!.deadline = undefined
      }
      reset('idle')
      let canPause = false
      peer.reserved = lease?.resumed?.call
      let lastPong = Date.now()
      d.lastSeenAt = lastPong
      let nextPing = lastPong + 5000
      socket.on('pong', () => {
        if (peer.socket === socket) d.lastSeenAt = lastPong = Date.now()
      })
      const timer = setInterval(() => {
        if (!live()) return end('lease')
        const now = Date.now()
        if (now - lastPong >= 15000 || socket.bufferedAmount > 256000) return end('timeout')
        if (now >= nextPing) {
          nextPing = now + 5000
          socket.ping()
        }
        if (peer.deadline && now >= peer.deadline) {
          if (d.status === 'ending') return end('timeout')
          hangup(peer, 'timeout')
        }
        if (d.status === 'connected' && (!available(d) || !peer.media?.live())) hangup(peer, 'unavailable')
      }, 500).unref()
      function end(reason: string) {
        if (peer!.socket !== socket) return
        clearInterval(timer)
        d.disconnectedAt = Date.now()
        d.disconnectReason = reason
        delete peer!.end
        delete peer!.socket
        delete peer!.lease
        delete peer!.dispatching
        void lease?.close(
          handoff &&
            d.status === 'connected' &&
            ['disconnect', 'shutdown', 'timeout', 'lease'].includes(reason),
        )
        socket.terminate()
        try {
          finish(peer!, reason)
        } catch {
          console.warn('SIM 离线记录保存失败')
        } finally {
          reset('offline')
        }
      }
      peer.end = end
      socket.on('close', () => end('disconnect'))
      socket.on('error', () => end('disconnect'))
      socket.on('message', (raw, binary) => {
        if (!live()) return end('lease')
        try {
          d.lastSeenAt = Date.now()
          // Frames already in flight while hanging up belong to the old call.
          if (binary) {
            if (d.status === 'ending') return
            if (!peer.media || !Buffer.isBuffer(raw)) return end('protocol')
            return peer.media.frame(raw)
          }
          const msg = report.parse(JSON.parse(String(raw)))
          if (msg.type === 'capabilities') {
            canPause = msg.pause
            d.deviceTts = !!msg.tts
            return
          }
          if (msg.type === 'ring') {
            if (d.status !== 'idle') return end('protocol')
            d.status = 'ringing'
            d.callId = randomUUID()
            peer.deadline = Date.now() + 60000
            socket.send(JSON.stringify({ type: 'ringing', callId: d.callId }))
            if (peer.config.autoAnswer && available(d))
              void execute(peer, { action: 'answer', callId: d.callId }, d.callId, 'SIM 自动接听').catch(() =>
                end('storage'),
              )
            return
          }
          if (msg.callId !== d.callId) return end('protocol')
          if (msg.type === 'ended') {
            finish(peer, 'remote')
            if (lease && peer.reserved === msg.callId) void lease.clear(msg.callId)
            delete peer.reserved
            reset('idle')
            return
          }
          if (d.status === 'ending') return
          if (msg.type === 'played') {
            if (!peer.media?.played(msg.clipId)) end('protocol')
            return
          }
          if (msg.type === 'uplink') {
            if (!flow || !peer.media || !d.flow) return end('protocol')
            d.flow.uploadTarget = msg.frames
            return
          }
          if (msg.type === 'gap' || msg.type === 'consumed' || msg.type === 'barge') {
            if (!flow || !peer.media) return end('protocol')
            if (msg.type === 'gap') return peer.media.gap(msg.dropped)
            if (msg.type === 'barge') return peer.media.barge(msg.clipId, msg.stopMs)
            if (!peer.media.consumed(msg.clipId, msg.bytes)) end('protocol')
            return
          }
          if (!['dialing', 'answering'].includes(d.status) || !available(d)) return end('protocol')
          if (lease && handoff && !peer.brief) {
            const call = d.callId!
            socket.pause()
            void lease
              .connect(call)
              .then((next) => {
                if (!next || !live() || d.callId !== call || !['dialing', 'answering'].includes(d.status))
                  return end('lease')
                connected(next)
                socket.resume()
              })
              .catch(() => end('storage'))
          } else connected()
        } catch {
          end('protocol')
        }
      })
      function connected(next?: string) {
        if (!live() || !available(d)) return end('lease')
        const session = open(d.id, d.agentId, peer!.brief)
        delete peer!.brief
        d.sessionId = session.id
        d.status = 'connected'
        const resumed = lease?.resumed && d.callId === lease.resumed.call ? lease.resumed : undefined
        d.startedAt = Date.now() - (resumed?.elapsedMs ?? 0)
        peer!.deadline = d.startedAt + 30 * 60000
        if (resumed) {
          session.status = 'human'
          session.unread = 1
          store.emit('sim.recovered', session.id, { deviceId: d.id, callId: d.callId, epoch: lease!.epoch })
        }
        peer!.media = simMedia({
          plan: voicePlan(d),
          d,
          session,
          store,
          runtime,
          gateway,
          socket: lease
            ? {
                send(data, callback) {
                  if (!live()) {
                    end('lease')
                    callback?.(Error('expired'))
                    return
                  }
                  socket.send(data, callback)
                },
              }
            : socket,
          schedule,
          counters,
          canPause,
          canSpeakOnDevice: () =>
            !!d.deviceTts && (!!d.preferDeviceTts || !activeVoiceModel(store.state, 'tts')),
          flow,
          pcm24: flow && pcm24,
          fail: () => {
            if (peer!.socket === socket) hangup(peer!, 'media')
          },
        })
        store.emit('sim.connected', session.id, { deviceId: d.id, callId: d.callId })
        store.save()
        if (!live()) return end('lease')
        if (next)
          socket.send(
            JSON.stringify({ type: 'recovery', callId: d.callId, ticket: next, resumed: !!resumed }),
          )
        peer!.media.begin()
      }
      try {
        socket.send(JSON.stringify({ type: 'ready', version: 1 }))
        if (lease?.resumed) {
          d.callId = lease.resumed.call
          connected(lease.resumed.ticket)
        }
        if (lease) socket.resume()
      } catch {
        end('storage')
      }
    }
  }
  function authorizeMedia(id: string, bearer: string | undefined) {
    const peer = peers.get(id)
    if (closed || !peer || !bearer || peer.closeDirect) return
    const expected = Buffer.from('Bearer ' + peer.config.token)
    const input = Buffer.from(bearer)
    if (expected.length !== input.length || !timingSafeEqual(expected, input)) return
    const media = peer.media
    if (
      peer.device.status !== 'connected' ||
      !peer.device.callId ||
      !media ||
      (peer.lease && !peer.lease.valid())
    )
      return
    const callId = peer.device.callId
    return (socket: WebSocket, autoPull = false) => {
      if (
        closed ||
        peer.closeDirect ||
        peer.device.status !== 'connected' ||
        peer.device.callId !== callId ||
        peer.media !== media ||
        (peer.lease && !peer.lease.valid())
      ) {
        socket.terminate()
        return
      }
      peer.closeDirect = attachDirectMedia(
        socket,
        {
          callId,
          pcm24: !!peer.device.flow?.pcm24,
          windowBytes: peer.device.flow?.windowBytes ?? 8192,
          live: () =>
            !closed &&
            peer.device.status === 'connected' &&
            peer.device.callId === callId &&
            peer.media === media &&
            (!peer.lease || peer.lease.valid()),
          subscribePull: media.subscribePull,
          pushAudio: media.pushAudio,
          holdDirect: media.holdDirect,
          interrupt: () => media.interrupt(),
        },
        autoPull,
        () => {
          delete peer.closeDirect
        },
      )
    }
  }
  return {
    router,
    traffic,
    canTakeover: ready,
    interrupt(sessionId: string) {
      for (const peer of peers.values())
        if (peer.device.sessionId === sessionId) return peer.media?.interrupt()
    },
    authorize,
    authorizeMedia,
    close() {
      closed = true
      for (const peer of peers.values()) {
        peer.claiming?.terminate()
        peer.end?.('shutdown')
      }
    },
  }
}
