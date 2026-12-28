import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { PhoneCall, Session } from '../conversation.ts'
import { phoneConfirmation, phoneExit } from '../speech.ts'
import type { RuntimeContext } from './tasks.ts'

export const phoneConfig = z.discriminatedUnion('direction', [
  z.strictObject({ direction: z.literal('inbound') }),
  z.strictObject({
    direction: z.literal('outbound'),
    contactId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,39}$/)
      .toUpperCase(),
    purpose: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[^\r\n]+$/),
  }),
])
type Config = z.infer<typeof phoneConfig>
export const callAction = z.strictObject({ action: z.enum(['answer', 'reject', 'no_answer']) })
type Action = z.infer<typeof callAction>['action']
type Emit = RuntimeContext['emit']

export function samePhone(s: Session, requested?: Config) {
  if (s.channel !== 'phone') return !requested
  if (requested?.direction !== 'outbound') return s.phone?.direction !== 'outbound'
  return (
    s.phone?.direction === 'outbound' &&
    requested.contactId === s.phone.contactId &&
    requested.purpose === s.phone.purpose
  )
}

export function startPhone(sessions: Session[], config: Config | undefined, now: number): PhoneCall {
  // Inbound creation represents answering. Older integrations submit the
  // caller's first utterance immediately and never supplied a direction.
  if (config?.direction !== 'outbound') return { direction: 'inbound', phase: 'connected', connectedAt: now }
  for (const s of sessions) {
    if (s.phone?.direction !== 'outbound' || s.phone.contactId !== config.contactId) continue
    if (s.phone.outcome === 'opted_out') throw Error('该模拟联系人已退订，请更换联系人')
    if (s.status !== 'ended') throw Error('该模拟联系人已有未结束的呼出，请先处理原通话')
  }
  return { ...config, phase: 'ringing' }
}

// Replace the record as a unit so commitSession's shallow rollback can
// restore the exact preceding phase together with the conversation.
export function finishPhone(s: Session, emit: Emit, reason?: PhoneCall['outcome']) {
  const call = s.phone
  if (!call) return
  const outcome =
    reason ?? (call.phase === 'ringing' ? 'cancelled' : call.phase === 'confirming' ? 'hung_up' : 'completed')
  const endedAt = Date.now()
  s.status = 'ended'
  s.updatedAt = endedAt
  s.phone = { ...call, phase: 'ended', outcome, endedAt }
  emit('phone.ended', s.id, {
    direction: call.direction,
    outcome,
    ...(call.connectedAt !== undefined && { durationMs: Math.max(0, endedAt - call.connectedAt) }),
  })
}

export function alreadyHandled(s: Session, action: Action) {
  const call = s.phone
  if (!call || call.direction !== 'outbound') throw Error('仅呼出仿真支持设置接听结果')
  if (
    action === 'answer'
      ? call.connectedAt !== undefined
      : call.outcome === (action === 'reject' ? 'rejected' : 'no_answer')
  )
    return true
  if (call.phase !== 'ringing' || s.status !== 'active') throw Error('当前通话已结束或已接通')
  return false
}

export function settleRinging(s: Session, action: Action, agentName: string, emit: Emit) {
  if (action !== 'answer') {
    finishPhone(s, emit, action === 'reject' ? 'rejected' : 'no_answer')
    emit('session.end', s.id, { reason: s.phone?.outcome })
    return
  }
  const call = s.phone!
  const now = Date.now()
  s.phone = { ...call, phase: 'confirming', connectedAt: now }
  s.updatedAt = now
  const id = randomUUID()
  // The agent speaks first. Never manufacture a customer turn to elicit it.
  s.messages.push({
    id,
    role: 'assistant',
    phoneControl: true,
    text: '您好，我是' + agentName + '。这次来电是为了' + call.purpose + '。现在方便聊几句吗？',
    createdAt: now,
  })
  emit('phone.answered', s.id, {
    direction: call.direction,
    messageId: id,
    ringMs: Math.max(0, now - s.createdAt),
  })
}

export function phoneDecision(s: Session, text: string) {
  const call = s.phone
  if (call?.direction !== 'outbound') return
  if (call.phase === 'ringing') throw Error('请先模拟客户接听')
  if (call.phase === 'ended') throw Error('会话已结束')
  const exit = phoneExit(call, text)
  if (exit) return exit
  if (call.phase !== 'confirming') return
  if (phoneConfirmation(text)) return 'confirmed'
  return 'clarify'
}

export function answerDecision(
  s: Session,
  decision: NonNullable<ReturnType<typeof phoneDecision>>,
  emit: Emit,
) {
  if (decision === 'confirmed') {
    s.phone = { ...s.phone!, phase: 'connected', confirmedAt: Date.now() }
    emit('phone.confirmed', s.id, { direction: 'outbound' })
    return '谢谢。关于' + s.phone.purpose + '，有什么想了解或反馈的吗？'
  }
  if (decision === 'clarify') return '请先确认现在是否方便通话。您可以说“方便”“现在不方便”或“不要再来电”。'
  finishPhone(s, emit, decision)
  emit('session.end', s.id, { reason: decision })
  return decision === 'opted_out' ? '已记录退订，今后不再向此模拟联系人呼出。' : '好的，感谢接听，再见。'
}
