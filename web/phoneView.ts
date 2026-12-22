import type { Session } from '../shared'
import { channels } from './ui'

type Translate = (label: string) => string
type Call = NonNullable<Session['phone']>

const direction = { inbound: '呼入', outbound: '呼出' }
const phase: Record<Call['phase'], string> = {
  ringing: '振铃中',
  confirming: '待客户确认',
  connected: '通话中',
  ended: '通话结束',
}
const result: Record<NonNullable<Call['outcome']>, string> = {
  no_answer: '无人接听',
  rejected: '客户拒接',
  cancelled: '已取消拨号',
  declined: '已婉拒',
  opted_out: '已退订',
  completed: '通话完成',
  hung_up: '已挂断',
}

export function waitingForCall(s: Session) {
  return s.phone?.phase === 'ringing' || s.phone?.phase === 'confirming'
}

export function phoneStatus(s: Session, tr: Translate) {
  const call = s.phone
  return call ? tr(call.outcome ? result[call.outcome] : phase[call.phase]) : ''
}

// Historical phone sessions predate direction tracking. Keep their channel
// label without guessing a direction, connection time or outcome.
export function phoneSummary(s: Session, tr: Translate) {
  return s.phone ? tr(direction[s.phone.direction]) + ' · ' + phoneStatus(s, tr) : tr(channels[s.channel])
}
