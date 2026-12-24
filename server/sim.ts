import { randomUUID, timingSafeEqual } from 'node:crypto'
import { Router } from 'express'
import { WebSocket } from 'ws'
import { z } from 'zod'
import { simGreetings, type SimDevice } from '../sim.ts'
import type { Session } from '../shared.ts'
import type { openStore } from './store.ts'
import type { createRuntime } from './runtime.ts'
import type { createGateway } from './gateway.ts'
import type { voiceQueue } from './voiceQueue.ts'
import { realtimeConfigured } from './realtime.ts'
import { simMedia } from './simMedia.ts'

const number = z.string().regex(/^\+[1-9]\d{6,14}$/)
const engine = z.enum(['cascade', 'realtime', 'parallel'])
const arbitrationMs = z.number().int().min(0).max(2000)
const configure = z.strictObject({ action: z.literal('configure'), engine, arbitrationMs })
const bindings = z
  .array(
    z.strictObject({
      tenant: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
      id: z.string().regex(/^[a-z0-9-]{1,40}$/),
      agentId: z.string().min(1).max(128),
      token: z.string().regex(/^[a-zA-Z0-9_-]{32,128}$/),
      autoAnswer: z.boolean().default(false),
      arbitrationMs: arbitrationMs.default(350),
      greetings: z.array(z.enum(simGreetings)).max(simGreetings.length).optional(),
      engine: engine.default('cascade'),
      allowedEngines: z.array(engine).min(1).max(3).optional(),
      provider: z.enum(['openai', 'dashscope']).default('openai'),
      allowDial: z.array(number).max(100).default([]),
    }),
  )
  .max(64)
const command = z.union([
  z.strictObject({ action: z.literal('dial'), number }),
  z.strictObject({ action: z.enum(['answer', 'hangup']), callId: z.uuid() }),
])
const report = z.union([
  z.strictObject({ type: z.literal('capabilities'), pause: z.boolean() }),
  z.strictObject({ type: z.literal('ring') }),
  z.strictObject({ type: z.enum(['connected', 'ended']), callId: z.uuid() }),
  z.strictObject({ type: z.literal('played'), callId: z.uuid(), clipId: z.uuid() }),
])

function loadBindings(tenant: string) {
  try {
    const rows = bindings.parse(JSON.parse(process.env.SERVICECAT_SIM_DEVICES || '[]'))
    if (
      new Set(rows.map((x) => x.tenant + '/' + x.id)).size !== rows.length ||
      new Set(rows.map((x) => x.token)).size !== rows.length ||
      rows.some(
        ({ engine, allowedEngines }) =>
          allowedEngines &&
          (!allowedEngines.includes(engine) || new Set(allowedEngines).size !== allowedEngines.length),
      )
    )
      throw new Error()
    return rows.filter((x) => x.tenant === tenant)
  } catch {
    // Never log a JSON parse error that could contain credentials or phone numbers.
    throw new Error('SERVICECAT_SIM_DEVICES 配置无效或设备、令牌重复')
  }
}

type Peer = {
  config: z.infer<typeof bindings>[number]
  device: SimDevice
  socket?: WebSocket
  deadline?: number
  media?: ReturnType<typeof simMedia>
  end?: (reason: string) => void
}

export function createSim(
  tenant: string,
  store: ReturnType<typeof openStore>,
  gateway: ReturnType<typeof createGateway>,
  runtime: ReturnType<typeof createRuntime>,
  open: (deviceId: string, agentId: string) => Session,
) {
  // Calls are bound to live sockets. Never resume or re-dial on restart.
  for (const s of store.state.sessions) {
    if (s.channel !== 'sim' || s.status === 'ended') continue
    runtime.interrupt(s.id, () => {
      s.status = 'ended'
      s.updatedAt = Date.now()
      store.emit('session.end', s.id, { operator: 'SIM', reason: 'restart' })
    })
  }
  const peers = new Map<string, Peer>()
  for (const config of loadBindings(tenant)) {
    const { id, agentId } = config
    peers.set(id, {
      config,
      device: {
        id,
        agentId,
        autoAnswer: config.autoAnswer,
        engine: config.engine,
        allowedEngines: config.allowedEngines ?? [config.engine],
        arbitrationMs: config.arbitrationMs,
        greetings: config.greetings,
        provider: config.provider,
        ready: false,
        status: 'offline',
        canDial: !!config.allowDial.length,
        rxBytes: 0,
        txBytes: 0,
      },
    })
  }
  const ready = () =>
    ['asr', 'tts'].every((kind) => store.state.models.some((m) => m.kind === kind && m.active))
  const available = (d: SimDevice) =>
    (d.engine === 'realtime' || ready()) &&
    (d.engine === 'cascade' || realtimeConfigured(d.provider)) &&
    store.state.agents.some((a) => a.id === d.agentId && a.enabled)
  const view = (d: SimDevice) => ({ ...d, ready: available(d) })
  const router = Router()
  router.get('/', (_req, res) =>
    res.json({ devices: [...peers.values()].map((p) => view(p.device)), ready: ready() }),
  )
  router.post('/:id', (req, res) => {
    const peer = peers.get(req.params.id)
    if (!peer) return res.status(404).json({ error: '设备不存在' })
    const d = peer.device
    if (req.body?.action === 'configure') {
      const next = configure.parse(req.body)
      if (!d.allowedEngines?.includes(next.engine))
        return res.status(403).json({ error: '设备未授权此语音路径' })
      if (!['idle', 'offline'].includes(d.status))
        return res.status(409).json({ error: '请在设备空闲或离线时调整语音路径' })
      store.commitConfig(() =>
        store.emit('sim.configure', '', {
          operator: res.locals.user.name,
          deviceId: d.id,
          previousEngine: d.engine,
          engine: next.engine,
          previousArbitrationMs: d.arbitrationMs,
          arbitrationMs: next.arbitrationMs,
        }),
      )
      d.engine = next.engine
      d.arbitrationMs = next.arbitrationMs
      return res.json(view(d))
    }
    const action = command.parse(req.body)
    if (peer.socket?.readyState !== WebSocket.OPEN) return res.status(409).json({ error: '设备离线' })
    if (action.action === 'dial' && !peer.config.allowDial.includes(action.number))
      return res.status(403).json({ error: '号码未获此设备授权' })
    if (
      action.action === 'dial'
        ? d.status !== 'idle'
        : d.callId !== action.callId ||
          (action.action === 'answer' && d.status !== 'ringing') ||
          d.status === 'ending'
    )
      return res.status(409).json({ error: '通话状态已变化' })
    if (action.action !== 'hangup' && !available(d))
      return res.status(409).json({ error: '请启用绑定的智能体并检查设备的语音模型配置' })
    const callId = action.action === 'dial' ? randomUUID() : action.callId
    execute(peer, action, callId, res.locals.user.name)
    res.json(view(d))
  })

  function execute(peer: Peer, action: z.infer<typeof command>, callId: string, operator: string) {
    const d = peer.device
    // Record administrative authorization durably before releasing a command.
    store.commitConfig(() =>
      store.emit('sim.' + action.action, '', {
        operator,
        deviceId: d.id,
        callId,
      }),
    )
    if (action.action === 'hangup') hangup(peer, 'admin')
    else {
      d.callId = callId
      d.status = action.action === 'dial' ? 'dialing' : 'answering'
      peer.deadline = Date.now() + 60000
      peer.socket!.send(
        JSON.stringify({
          type: action.action,
          callId,
          ...(action.action === 'dial' && { number: action.number }),
        }),
      )
    }
  }

  function finish(peer: Peer, reason: string) {
    const d = peer.device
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
      rxBytes: d.rxBytes,
      txBytes: d.txBytes,
      durationMs: Date.now() - d.startedAt!,
    }
    if (session.status === 'ended') {
      store.emit('sim.ended', session.id, data)
      store.save()
      return
    }
    runtime.interrupt(session.id, () => {
      session.status = 'ended'
      session.updatedAt = Date.now()
      store.emit('sim.ended', session.id, data)
      store.emit('session.end', session.id, { operator: 'SIM' })
    })
  }
  function hangup(peer: Peer, reason: string) {
    const d = peer.device
    if (!d.callId || d.status === 'ending') return
    d.status = 'ending'
    peer.deadline = Date.now() + 5000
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
    if (!peer || peer.socket || !bearer) return
    const expected = Buffer.from('Bearer ' + peer.config.token)
    const input = Buffer.from(bearer)
    if (expected.length !== input.length || !timingSafeEqual(expected, input)) return
    return (socket: WebSocket, schedule: ReturnType<typeof voiceQueue>) => {
      if (peer.socket) return socket.terminate()
      peer.socket = socket
      const d = peer.device
      function reset(status: 'idle' | 'offline') {
        d.status = status
        if (d.sessionId) d.lastSessionId = d.sessionId
        delete d.sessionId
        delete d.callId
        delete d.startedAt
        d.rxBytes = d.txBytes = 0
        peer!.deadline = undefined
      }
      reset('idle')
      let canPause = false
      let lastPong = Date.now()
      d.lastSeenAt = lastPong
      let nextPing = lastPong + 5000
      socket.on('pong', () => {
        if (peer.socket === socket) d.lastSeenAt = lastPong = Date.now()
      })
      const timer = setInterval(() => {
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
        if (peer.socket !== socket) return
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
            return
          }
          if (msg.type === 'ring') {
            if (d.status !== 'idle') return end('protocol')
            d.status = 'ringing'
            d.callId = randomUUID()
            peer.deadline = Date.now() + 60000
            socket.send(JSON.stringify({ type: 'ringing', callId: d.callId }))
            if (peer.config.autoAnswer && available(d))
              execute(peer, { action: 'answer', callId: d.callId }, d.callId, 'SIM 自动接听')
            return
          }
          if (msg.callId !== d.callId) return end('protocol')
          if (msg.type === 'ended') {
            finish(peer, 'remote')
            reset('idle')
            return
          }
          if (d.status === 'ending') return
          if (msg.type === 'played') return peer.media?.played(msg.clipId)
          if (!['dialing', 'answering'].includes(d.status) || !available(d)) return end('protocol')
          const session = open(d.id, d.agentId)
          d.sessionId = session.id
          d.status = 'connected'
          d.startedAt = Date.now()
          peer.deadline = d.startedAt + 30 * 60000
          peer.media = simMedia({
            d,
            session,
            store,
            runtime,
            gateway,
            socket,
            schedule,
            canPause,
            fail: () => hangup(peer, 'media'),
          })
          store.emit('sim.connected', session.id, { deviceId: d.id, callId: d.callId })
          store.save()
          socket.send(JSON.stringify({ type: 'stream', callId: d.callId }))
        } catch {
          end('protocol')
        }
      })
      socket.send(JSON.stringify({ type: 'ready', version: 1 }))
    }
  }
  return {
    router,
    canTakeover: ready,
    authorize,
    close() {
      for (const peer of peers.values()) peer.end?.('shutdown')
    },
  }
}
