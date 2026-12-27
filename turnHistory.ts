import { maxBranchHistory } from './sandbox.ts'
import type { Message, Session } from './shared.ts'

export type HistoryInput = {
  text: string
  interrupted: boolean
  attached: boolean
  aiResumed?: true
  feeClosed?: true
}

// Polite closure can be classified as a backchannel. Keep that
// boundary when projecting a transcript without control messages.
export function endsFeeTopic(m: Message) {
  return (
    m.role === 'user' &&
    !!m.caseInfo?.backchannel &&
    /^(?:谢谢(?:你|您)?|再见|多谢|thanks?|thank you|bye)[。！.! ]*$/i.test(m.text.trim())
  )
}

const control = (m: Message) => m.phoneControl || m.caseInfo?.backchannel || m.caseInfo?.playbackPause
const project = (m: Message, prior: boolean): HistoryInput => ({
  text: m.text.trim(),
  ...(m.caseInfo?.aiResumed && { aiResumed: true }),
  // Never copy a later interruption back onto the selected turn.
  interrupted: prior && !!m.caseInfo?.interrupted,
  attached: !!m.attachments?.length,
})

// Both the synchronous route evaluator and the isolated runtime start from
// this exact prefix. No attachment data, replies, task receipts or mutable
// intent statuses cross the boundary. Keep the original customer ordinals
// for continuation links, including when control messages are skipped.
export function readTurnHistory(session: Session, messageId: string) {
  const at = session.messages.findIndex((m) => m.id === messageId)
  const selected = session.messages[at]
  if (
    !selected ||
    selected.role !== 'user' ||
    (selected.turnId && selected.turnId !== messageId) ||
    selected.streaming ||
    session.pendingReply?.turnId === messageId ||
    session.messages.some(
      (m, i) => (i !== at && m.id === messageId) || (m.turnId === messageId && m.streaming),
    )
  )
    return
  const anchor = project(selected, false)
  if (selected.caseInfo?.humanOnly) return { anchor, error: 'human' as const }
  if (control(selected) || !anchor.text) return { anchor, error: 'control' as const }
  const prefix: HistoryInput[] = []
  const positions: number[] = []
  let ordinal = 1
  let length = 0
  for (let i = 0; i < at; i++) {
    const m = session.messages[i]
    if (m.streaming || session.pendingReply?.turnId === m.id) return
    if (m.role !== 'user') continue
    const position = ordinal++
    if (prefix.length && endsFeeTopic(m)) prefix[prefix.length - 1].feeClosed = true
    if (m.caseInfo?.humanOnly || control(m) || (!m.text.trim() && !m.attachments?.length)) continue
    length += m.text.length
    if (prefix.length >= maxBranchHistory || length > 96000) return { anchor, error: 'tooLong' as const }
    positions.push(position)
    prefix.push(project(m, true))
  }
  return { anchor, prefix, positions, ordinal }
}
