import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import { voicePlan, type SimDevice } from '../sim.ts'
import type { State } from '../shared.ts'
import { checkBrief } from './brief.ts'
import { command, configure, type Action } from './simProtocol.ts'

// The admin API receives only the device view and the predicates needed for
// authorisation. Sockets, bearer tokens and number lists stay with the peer.
type Fleet<P> = {
  state: State
  peers: ReadonlyMap<string, P>
  ready: () => boolean
  available: (device: SimDevice) => boolean
  online: (peer: P) => boolean
  busy: (peer: P) => boolean
  canDial: (peer: P, number: string) => boolean
  audit: (data: Record<string, unknown>) => void
  execute: (peer: P, action: Action, callId: string, operator: string) => Promise<boolean>
}
export function simControl<P extends { device: SimDevice }>({
  state,
  peers,
  ready,
  available,
  online,
  busy,
  canDial,
  audit,
  execute,
}: Fleet<P>) {
  const view = (d: SimDevice) => ({ ...d, ready: available(d) })
  const router = Router()
  router.get('/', (_req, res) =>
    res.json({ devices: [...peers.values()].map((p) => view(p.device)), ready: ready() }),
  )
  router.post('/:id', async (req, res) => {
    const peer = peers.get(req.params.id)
    if (!peer) return res.status(404).json({ error: '设备不存在' })
    const d = peer.device
    if (busy(peer)) return res.status(409).json({ error: '设备正在确认连接或指令' })
    if (req.body?.action === 'configure') {
      const next = configure.parse(req.body)
      if (!d.allowedEngines?.includes(next.engine))
        return res.status(403).json({ error: '设备未授权此语音路径' })
      if (!['idle', 'offline'].includes(d.status))
        return res.status(409).json({ error: '请在设备空闲或离线时调整语音路径' })
      audit({
        operator: res.locals.user.name,
        deviceId: d.id,
        previousEngine: d.engine,
        engine: next.engine,
        previousArbitrationMs: d.arbitrationMs,
        arbitrationMs: next.arbitrationMs,
        ...(next.preferDeviceTts !== undefined && {
          previousPreferDeviceTts: d.preferDeviceTts,
          preferDeviceTts: next.preferDeviceTts,
        }),
      })
      d.engine = next.engine
      d.arbitrationMs = next.arbitrationMs
      if (next.preferDeviceTts !== undefined) d.preferDeviceTts = next.preferDeviceTts
      return res.json(view(d))
    }
    const action = command.parse(req.body)
    if (!online(peer)) return res.status(409).json({ error: '设备离线' })
    if (action.action === 'dial' && !canDial(peer, action.number))
      return res.status(403).json({ error: '号码未获此设备授权' })
    if (
      action.action === 'dial'
        ? d.status !== 'idle'
        : d.callId !== action.callId ||
          (action.action === 'answer' && d.status !== 'ringing') ||
          (action.action === 'speak' && d.status !== 'connected') ||
          d.status === 'ending'
    )
      return res.status(409).json({ error: '通话状态已变化' })
    if (action.action !== 'hangup' && !available(d))
      return res.status(409).json({ error: '请启用绑定的智能体并检查设备的语音模型配置' })
    if (action.action !== 'hangup' && action.action !== 'speak' && action.brief) {
      const { primary, greetingCandidate } = voicePlan(d)
      if (primary !== 'cascade' || greetingCandidate)
        return res.status(409).json({ error: '请使用级联并关闭实时问候候选后再设置通话背景' })
      checkBrief(state, action.brief)
    }
    const callId = action.action === 'dial' ? randomUUID() : action.callId
    if (!(await execute(peer, action, callId, res.locals.user.name)))
      return res.status(409).json({ error: '设备归属或通话状态已变化' })
    res.json(view(d))
  })

  return router
}
