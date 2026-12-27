import { WebSocket } from 'ws'
import type { SimDevice } from '../sim.ts'
import type { Session } from '../shared.ts'
import type { DeviceLease } from './simLease.ts'
import type { Action } from './simProtocol.ts'

export type ControlPeer = {
  device: SimDevice
  socket?: WebSocket
  lease?: DeviceLease
  reserved?: string
  dispatching?: boolean
  deadline?: number
  brief?: Session['brief']
  end?: (reason: string) => void
}

// One authorization path for manual actions and automatic answers. Reserve
// before releasing the command. Recheck socket and device state after the RPC.
export function simCommands<P extends ControlPeer>(
  available: (device: SimDevice) => boolean,
  audit: (type: string, data: Record<string, unknown>) => void,
  hangup: (peer: P, reason: string) => void,
  speak?: (peer: P, text: string) => void,
) {
  return async function execute(peer: P, action: Action, callId: string, operator: string) {
    const lease = peer.lease
    if (peer.dispatching || (lease && !lease.valid())) return false
    if (!lease || action.action === 'hangup' || action.action === 'speak') {
      issue(peer, action, callId, operator)
      return true
    }
    const { status, callId: previous } = peer.device
    peer.dispatching = true
    try {
      if (!(await lease.reserve(callId)) || lease !== peer.lease) return false
      if (
        peer.device.status !== status ||
        peer.device.callId !== previous ||
        !available(peer.device) ||
        peer.socket?.readyState !== WebSocket.OPEN
      ) {
        peer.end?.('lease')
        return false
      }
      peer.reserved = callId
      issue(peer, action, callId, operator)
      return true
    } catch (error) {
      if (lease === peer.lease) peer.end?.('storage')
      throw error
    } finally {
      if (lease === peer.lease) peer.dispatching = false
    }
  }
  function issue(peer: P, action: Action, callId: string, operator: string) {
    const d = peer.device
    // Record administrative authorization durably before releasing a command.
    audit('sim.' + action.action, {
      operator,
      deviceId: d.id,
      callId,
      ...(peer.lease && { epoch: peer.lease.epoch }),
    })
    if (peer.lease && !peer.lease.valid()) throw Error('SIM 租约已过期')
    if (action.action === 'hangup') hangup(peer, 'admin')
    else if (action.action === 'speak') speak?.(peer, action.text)
    else {
      peer.brief = action.brief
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
}
