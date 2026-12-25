import type { Agent, Attachment, Message, Session } from '../shared.ts'
import type { Generate } from '../models.ts'
import type { Plan, turnModelPlan } from './intentPlan.ts'
import type { KnowledgePrompt } from './knowledgeQuery.ts'
import { detectInjection, redactPII } from './turnSafety.ts'
import { systemPrompt } from './phrases.ts'

// Data URLs are validated on admission. A UTF-16 code unit needs at most
// three UTF-8 bytes. Decode just enough complete base64 blocks for the
// requested prefix, even for a two-megabyte attachment.
const textUnits = 12000
const encodedPrefix = 4 * textUnits
function attachmentText(file: Attachment) {
  if (!/^text\//.test(file.mime) || !file.url.startsWith('data:') || !file.url.includes(';base64,')) return ''
  const start = file.url.indexOf(',') + 1
  return (
    '\n' +
    file.name +
    '\n' +
    Buffer.from(file.url.slice(start, start + encodedPrefix), 'base64')
      .toString('utf8')
      .slice(0, textUnits)
  )
}

export function inputRisk(text: string, attachments: Attachment[]) {
  const reason = detectInjection(text)
  if (reason || !attachments.length) return reason
  return detectInjection(text + attachments.map(attachmentText).join(''))
}

// Keep only a reference to unchanged, already-screened plain text. Deleted
// messages disappear with their WeakMap keys. Never cache publication checks,
// attachment content, redacted copies or the output of an earlier model.
const cleanUserText = new WeakMap<Message, string>()
function history(session: Session, filter: (message: Message) => string, mask: (text: string) => string) {
  const history: Parameters<Generate>[0]['messages'] = []
  let considered = 0
  for (let n = session.messages.length - 1; n >= 0 && considered < 16; n--) {
    const m = session.messages[n]
    if (m.role === 'system' || !(m.text || m.attachments?.length)) continue
    considered++
    if (
      m.guided ||
      (m.caseInfo?.interrupted && !m.caseInfo.voiceRouting && m.caseInfo.orchestration?.reason === 'media') ||
      m.caseInfo?.safety?.injection ||
      m.caseInfo?.safety?.memory === 'saved' ||
      m.caseInfo?.safety?.memory === 'forgotten'
    )
      continue
    const decision = m.caseInfo?.recognition?.decision
    if (decision === 'conflict' || decision === 'low') continue
    // Keep the original transcript intact. Never remove customer input or
    // refill filtered slots with older conversation outside this window.
    const text = m.role === 'assistant' ? filter(m) : m.text
    if (!text.trim() && !m.attachments?.length) continue
    const clean = m.role === 'user' && cleanUserText.get(m) === text
    if (!clean && m.role === 'user' && detectInjection(text)) continue
    const visible = text.slice(0, textUnits)
    const safe = clean ? visible : mask(visible)
    if (!clean && m.role === 'user' && text === safe) cleanUserText.set(m, text)
    history.push({
      role: m.role === 'user' ? 'user' : 'assistant',
      content: safe || '请分析附件。',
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
  preference,
  safety,
  historyText,
}: {
  decision: NonNullable<ReturnType<typeof turnModelPlan>>
  agent: Agent
  session: Session
  modelNodes: Plan[]
  text: string
  attachments: Attachment[]
  prompt?: KnowledgePrompt
  preference?: string
  safety?: import('../agentPolicy.ts').TurnSafety
  historyText: (session: Session, message: Message, prompt: KnowledgePrompt) => string
}) {
  function mask(value: string) {
    const clean = redactPII(value)
    if (value !== clean && safety) safety.masked = (safety.masked ?? 0) + 1
    return clean
  }
  const system = systemPrompt(
    prompt ? { ...agent, knowledge: prompt.filterCopies(agent.knowledge) } : agent,
    modelNodes.map((p) => p.model || ''),
  )
  const { node, input } = decision
  const scoped = node.intent.topic
  const prior =
    input || scoped
      ? [{ role: 'user' as const, content: mask(input || node.inputText || text) }]
      : history(session, (message) => (prompt ? historyText(session, message, prompt) : message.text), mask)
  const remember = preference && !scoped && !input
  if (remember && safety) safety.memory = 'used'
  const messages = [
    { role: 'system' as const, content: mask(remember ? system + '\n' + preference : system) },
    ...prior,
  ]
  const files = input || scoped?.action === 'filter' ? [] : attachments
  if (files.length) {
    const last = messages.at(-1)!
    last.content = mask(last.content + files.map(attachmentText).join(''))
  }
  const images = files.filter((a) => a.mime.startsWith('image/')).map((a) => a.url)
  return { messages, images }
}
