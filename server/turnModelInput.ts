import type { Agent, Attachment, Message, Session } from '../shared.ts'
import type { Generate } from '../models.ts'
import type { Plan, turnModelPlan } from './intentPlan.ts'
import type { KnowledgePrompt } from './knowledgeQuery.ts'
import { systemPrompt } from './phrases.ts'

// Data URLs are validated on admission. A UTF-16 code unit needs at most
// three UTF-8 bytes. Decode just enough complete base64 blocks for the
// requested prefix, even for a two-megabyte attachment.
const textUnits = 12000
const encodedPrefix = 4 * textUnits
function history(session: Session, filter: (message: Message) => string) {
  const history: Parameters<Generate>[0]['messages'] = []
  let considered = 0
  for (let n = session.messages.length - 1; n >= 0 && considered < 16; n--) {
    const m = session.messages[n]
    if (m.role === 'system' || !(m.text || m.attachments?.length)) continue
    considered++
    const decision = m.caseInfo?.recognition?.decision
    if (decision === 'conflict' || decision === 'low') continue
    // Keep the original transcript intact. Never remove customer input or
    // refill filtered slots with older conversation outside this window.
    const text = m.role === 'assistant' ? filter(m) : m.text
    if (!text.trim() && !m.attachments?.length) continue
    history.push({
      role: m.role === 'user' ? 'user' : 'assistant',
      content: text.slice(0, textUnits) || '请分析附件。',
    })
  }
  return history.reverse()
}

// The selected model receives only the permitted clause and attachments.
// This projection has no model connection, storage or streaming callbacks.
export function turnModelInput({
  decision,
  agent,
  session,
  modelNodes,
  text,
  attachments,
  prompt,
  historyText,
}: {
  decision: NonNullable<ReturnType<typeof turnModelPlan>>
  agent: Agent
  session: Session
  modelNodes: Plan[]
  text: string
  attachments: Attachment[]
  prompt?: KnowledgePrompt
  historyText: (session: Session, message: Message, prompt: KnowledgePrompt) => string
}) {
  const system = systemPrompt(
    prompt ? { ...agent, knowledge: prompt.filterCopies(agent.knowledge) } : agent,
    modelNodes.map((p) => p.model || ''),
  )
  const { node, input } = decision
  const scoped = node.intent.topic
  const prior =
    input || scoped
      ? [{ role: 'user' as const, content: input || node.inputText || text }]
      : history(session, (message) => (prompt ? historyText(session, message, prompt) : message.text))
  const messages = [{ role: 'system' as const, content: system }, ...prior]
  const files = input || scoped?.action === 'filter' ? [] : attachments
  for (const file of files) {
    if (/^text\//.test(file.mime) && file.url.startsWith('data:') && file.url.includes(';base64,')) {
      const start = file.url.indexOf(',') + 1
      messages.at(-1)!.content +=
        '\n' +
        file.name +
        '\n' +
        Buffer.from(file.url.slice(start, start + encodedPrefix), 'base64')
          .toString('utf8')
          .slice(0, textUnits)
    }
  }
  const images = files.filter((a) => a.mime.startsWith('image/')).map((a) => a.url)
  return { messages, images }
}
