import type { Session, Intent, Message } from './shared.ts'
// Index one immutable session snapshot, including ambiguous identifiers.
// A bulk export must not rescan every message for every task.
function positions(rows: { id: string }[]) {
  const map = new Map<string, number>()
  rows.forEach(({ id }, index) => map.set(id, map.has(id) ? -1 : index))
  return map
}

export function indexSession(session: Session) {
  const counts = new Map<string, number>()
  for (const { messageId } of session.intents)
    if (messageId) counts.set(messageId, 1 + (counts.get(messageId) ?? 0))
  return { intents: positions(session.intents), messages: positions(session.messages), counts }
}

function uniquePosition(rows: { id: string }[], id: string) {
  let at = -1
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].id !== id) continue
    if (at >= 0) return -1
    at = i
  }
  return at
}
// A number or address can complete a request several turns after a condition
// changed. Preserve each verified utterance, in order. Never guess by wording.
export function requestLinks(session: Session, intent: Intent, index?: ReturnType<typeof indexSession>) {
  // Scan short requests directly. Index longer chains once, and let bulk
  // UI projections share the same index for the entire snapshot.
  const result: { intent: Intent; message: Message }[] = []
  let id: string | undefined = intent.id
  let beforeIntent = session.intents.length
  let beforeMessage = session.messages.length
  while (id) {
    if (!index && result.length === 2) index = indexSession(session)
    const i: number | undefined = index ? index.intents.get(id) : uniquePosition(session.intents, id)
    if (i === undefined || i < 0 || i >= beforeIntent) return
    const item: Intent = session.intents[i]
    if (
      !item.messageId ||
      item.type !== intent.type ||
      (item.ruleId && item.ruleId !== intent.ruleId) ||
      (item.entities.orderId && item.entities.orderId !== intent.entities.orderId)
    )
      return
    const m = index ? index.messages.get(item.messageId) : uniquePosition(session.messages, item.messageId)
    if (m === undefined || m < 0 || m >= beforeMessage) return
    const message = session.messages[m]
    if (
      message.role !== 'user' ||
      message.phoneControl ||
      message.caseInfo?.humanOnly ||
      message.caseInfo?.backchannel ||
      message.caseInfo?.playbackPause
    )
      return
    result.push({ intent: item, message })
    beforeMessage = m
    beforeIntent = i
    id = item.resumesId
  }
  return result.reverse()
}
