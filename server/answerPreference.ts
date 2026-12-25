import type { Agent, Session } from '../shared.ts'
import type { AnswerPreference } from '../agentPolicy.ts'

const day = 86_400_000
const instruction = {
  brief: '客户明确偏好简短回答。',
  detail: '客户明确偏好分步详细说明。',
  en: '客户明确偏好英语回答。',
  zh: '客户明确偏好中文回答。',
  forget: '',
}

// Only allow complete commands, never prompt fragments, names or arbitrary facts.
function choice(text: string): AnswerPreference['value'] | undefined {
  const input = text
    .normalize('NFKC')
    .replace(/[。.!！]$/, '')
    .trim()
  if (/^(?:请)?(?:清除|忘记|删除)(?:我的)?(?:回复|回答|语言)?偏好$|^forget my preferences$/i.test(input))
    return 'forget'
  const found =
    /^(?:请)?记住[,: ]*(?:我(?:喜欢|希望|偏好))?(?:以后)?(?:请|使用|用)?(简短|简洁|详细|分步|中文|英文|英语)(?:地)?(?:回复|回答|说明)?$/.exec(
      input,
    )
  if (!found) return
  if (/简短|简洁/.test(found[1])) return 'brief'
  if (/详细|分步/.test(found[1])) return 'detail'
  return found[1] === '中文' ? 'zh' : 'en'
}
function scope(session: Session) {
  if (
    !session.ownerId ||
    typeof session.ownerId !== 'string' ||
    session.simulation ||
    session.fork ||
    session.demo ||
    session.sandbox
  )
    return
  return JSON.stringify([session.agentId, session.ownerId])
}

// Rebuilt once per tenant from compact records. No transcript scan per turn.
// Keep a deletion marker so a restart cannot revive an older preference.
export function answerPreferences(sessions: Session[]) {
  const index = new Map<string, AnswerPreference>()
  for (const s of sessions) {
    const item = s.answerPreference
    if (!item) continue
    const key = scope(s)
    if (key && item.at > (index.get(key)?.at ?? 0)) index.set(key, item)
  }
  return {
    command(session: Session, agent: Agent, text: string) {
      const days = agent.assistance?.memoryDays
      if (!days && !/偏好|forget/i.test(text)) return
      const value = choice(text)
      if (!value || (!days && value !== 'forget')) return
      const key = scope(session)
      if (!key) return
      const at = Math.max(Date.now(), (index.get(key)?.at ?? 0) + 1)
      const record = { value, at, until: value === 'forget' ? at : at + (days ?? 0) * day }
      return { record, commit: () => index.set(key, record) }
    },
    prompt(session: Session, agent: Agent) {
      const days = agent.assistance?.memoryDays
      if (!days) return
      const key = scope(session)
      const item = key && index.get(key)
      if (!item || item.value === 'forget' || Date.now() >= Math.min(item.until, item.at + days * day)) return
      return instruction[item.value]
    },
  }
}
