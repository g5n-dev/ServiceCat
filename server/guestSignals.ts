import { z } from 'zod'
import type { EventRecord, Message, Session } from '../shared.ts'
import { voiceLabels, type Category } from './intentProbe.ts'

const stages = new Map([
  ['matched', '已识别'],
  ['missing', '待补充'],
  ['waiting_approval', '待审批'],
  ['executing', '执行中'],
  ['completed', '已完成'],
  ['partial', '部分完成'],
  ['interrupted', '已打断'],
  ['uncertain', '待核实'],
  ['cancelled', '处理已停止'],
  ['blocked', '已拦截'],
  ['failed', '失败'],
])

// Build once per projection. Never forward a tenant-defined rule name, intent
// ID, hypothesis, task result or private turn metadata to the visitor.
export function guestProgress(session: Session) {
  const users = new Set(session.messages.filter((m) => m.role === 'user').map((m) => m.id))
  const progress = new Map<string, NonNullable<Message['voiceProgress']>>()
  for (const intent of session.intents) {
    const { messageId, type, status } = intent
    const stage = stages.get(status)
    if (!stage || !messageId || !users.has(messageId) || !Object.hasOwn(voiceLabels, type)) continue
    const label = intent.inquiryFor ? '查询进度' : voiceLabels[type as Category]
    const rows = progress.get(messageId) ?? []
    if (!rows.some((row) => row.label === label && row.stage === stage)) rows.push({ label, stage })
    progress.set(messageId, rows)
  }
  return (message: Pick<Message, 'id' | 'role' | 'caseInfo' | 'turnId'>) => {
    if (message.role === 'user') {
      const decision = message.caseInfo?.recognition?.decision
      if (decision === 'low' || decision === 'conflict')
        return { voiceProgress: [{ label: '需要澄清', stage: '待补充' }] }
      const voiceProgress = progress.get(message.id)
      if (voiceProgress) return { voiceProgress }
    }
    if (
      (message.role === 'assistant' || (message.role === 'system' && session.channel === 'voice')) &&
      message.turnId &&
      users.has(message.turnId)
    )
      return { voiceReplyTo: message.turnId }
  }
}

const observation = z.strictObject({
  messageId: z.string().min(1).max(128),
  attemptId: z.uuid(),
  phase: z.enum(['playing', 'ended', 'interrupted', 'failed']),
  manual: z.boolean(),
  part: z.literal('lead').optional(),
})

// Browser receipts are observations only. Never let a late start overwrite a
// terminal result or count manual retries as an automatic delivery.
export function guestPlayback(session: Session, events: EventRecord[], body: unknown) {
  const value = observation.parse(body)
  if (session.status === 'ended') return
  const reply = session.messages.findLast((m) => m.id === value.messageId)
  const lead = value.part === 'lead'
  if (lead && (!reply?.voiceLead || value.manual)) return
  if (!reply?.turnId || reply.role !== 'assistant' || (reply.streaming && !lead)) return
  if (!session.messages.some((m) => m.role === 'user' && m.id === reply.turnId)) return
  const attempts = new Set<unknown>()
  for (const { sessionId, type, data } of events) {
    if (
      type !== 'voice.playback' ||
      sessionId !== session.id ||
      data.messageId !== value.messageId ||
      data.manual !== value.manual ||
      data.part !== value.part
    )
      continue
    attempts.add(data.attemptId)
    if (data.attemptId === value.attemptId && (data.phase !== 'playing' || value.phase === 'playing')) return
  }
  // The interruption and the playback update are separate requests. Only
  // close an already observed prefix attempt after generation was stopped.
  if (
    !value.manual &&
    reply.interrupted &&
    (!lead || value.phase === 'playing' || !attempts.has(value.attemptId))
  )
    return
  // Bound observations per reply within the recent event window. A visitor
  // may keep listening locally even after the audit sample is full.
  if (!attempts.has(value.attemptId) && attempts.size >= (value.manual ? 5 : 1)) return
  return { ...value, turnId: reply.turnId }
}
