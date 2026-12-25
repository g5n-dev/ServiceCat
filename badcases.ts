import { sequenceSeparator, type Evaluation } from './routing.ts'
import type { Session } from './conversation.ts'
import type { EventRecord, Task } from './execution.ts'

export const caseCauses = {
  intent: '意图识别',
  knowledge: '知识缺口',
  answer: '回复质量',
  action: '执行异常',
  voice: '语音识别',
  other: '其他',
} as const
export const caseStatuses = {
  open: '待分析',
  fixing: '处理中',
  review: '待复测',
  closed: '已关闭',
} as const

export type BadCase = {
  autoReasons?: import('./qualityConfig.ts').InspectionRule[]
  id: string
  agentId: string
  text: string
  expected: string
  observed: string
  cause: keyof typeof caseCauses
  owner: string
  outcome: string
  notes: string
  status: keyof typeof caseStatuses
  sessionId?: string
  messageId?: string
  eventId?: string
  createdAt: number
  updatedAt: number
  createdBy: string
  updatedBy: string
  actual?: string
  passed?: boolean
  at?: number
}

export type CaseSource = { sessionId?: string; messageId?: string; eventId?: string }
export type CaseFields = Pick<BadCase, 'expected' | 'cause' | 'owner' | 'outcome' | 'notes' | 'status'>

// A promoted case only duplicates its formal test while both still describe the same check.
export function sameSample(test: Evaluation, item: BadCase) {
  return test.agentId === item.agentId && test.text === item.text && test.expected === item.expected
}

export function additionalBadCases(state: { evaluations: Evaluation[]; badCases?: BadCase[] }) {
  if (!state.badCases?.length) return []
  const formal = new Map(state.evaluations.map((test) => [test.id, test]))
  return state.badCases.filter((item) => {
    const test = formal.get('bc-' + item.id)
    return item.expected.trim() && (!test || !sameSample(test, item))
  })
}

// Resolve the same immutable origin in the editor and on the server. In
// particular, a delayed execution can belong to an earlier customer turn.
export function caseOrigin(
  state: { sessions: Session[]; events: EventRecord[]; tasks: Task[] },
  source: CaseSource,
) {
  const eventIndex = source.eventId ? state.events.findIndex((item) => item.id === source.eventId) : -1
  const event = state.events[eventIndex]
  if (source.eventId && !event?.sessionId) throw new Error('该事件不存在或未关联会话')
  const id = event?.sessionId || source.sessionId
  const session = state.sessions.find((item) => item.id === id)
  if (!session || (source.sessionId && session.id !== source.sessionId))
    throw new Error('来源会话不存在或与事件不匹配')
  const users = session.messages.filter(
    (m) => m.role === 'user' && !m.inherited && (m.text.trim() || m.attachments?.length),
  )
  const intentId =
    event?.intentId ||
    (event?.taskId && state.tasks.find((t) => t.sessionId === id && t.id === event.taskId)?.intentId)
  const intent = intentId ? session.intents.find((i) => i.id === intentId) : undefined
  // Old speech events may share the preceding turn's trace. Only a tagged
  // segment can resolve to a later message on its own trace.
  const audio = event && /^(asr|audio)\./.test(event.type)
  const received =
    event &&
    (!audio || (typeof event.data.speechId === 'string' && event.data.speechId)) &&
    state.events.find(
      (e, i) =>
        (!audio || i > eventIndex) &&
        e.sessionId === id &&
        e.traceId === event.traceId &&
        (e.type === 'message.received' || e.type === 'message.user' || e.type === 'interaction.backchannel'),
    )
  const direct = event && session.messages.find((m) => m.id === event.data.messageId)
  const target =
    intent?.messageId ??
    event?.data.turnId ??
    direct?.turnId ??
    (direct?.role === 'user' ? direct.id : undefined) ??
    (received && received.data.messageId)
  const linked = event && users.find((m) => m.id === target)
  const message = source.messageId
    ? users.find((m) => m.id === source.messageId)
    : linked || (event ? undefined : users.at(-1))
  if ((source.messageId && !message) || (linked && message?.id !== linked.id))
    throw new Error('请选择来源会话中对应的用户消息')
  const detected =
    message &&
    session.intents
      .filter((i) => i.messageId === message.id)
      .map((i) => i.type)
      .join(sequenceSeparator)
  const transcript =
    event && /^asr\./.test(event.type) && typeof event.data.text === 'string' ? event.data.text.trim() : ''
  if (transcript && message && !linked) throw new Error('请选择来源会话中对应的用户消息')
  return {
    session,
    users,
    event,
    message,
    linked: linked || !!transcript,
    text: message?.text.trim() || transcript,
    observed: detected || intent?.type || 'unknown',
  }
}

export function matchingCase(cases: BadCase[], candidate: CaseSource & { agentId: string; text: string }) {
  const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/gu, ' ')
  return cases.find(
    (item) =>
      (candidate.eventId && item.eventId === candidate.eventId) ||
      (candidate.messageId &&
        item.sessionId === candidate.sessionId &&
        item.messageId === candidate.messageId) ||
      (!candidate.messageId &&
        !candidate.eventId &&
        !item.messageId &&
        !item.eventId &&
        item.sessionId === candidate.sessionId &&
        item.agentId === candidate.agentId &&
        normalize(item.text) === normalize(candidate.text)),
  )
}
