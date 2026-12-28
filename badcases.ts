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
  // Set only when promotion reuses a formal case collected from this turn.
  evaluationId?: string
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
  // Traceable source when the case was promoted from a race outcome.
  race?: RaceCaseSource
  createdAt: number
  updatedAt: number
  createdBy: string
  updatedBy: string
  actual?: string
  passed?: boolean
  at?: number
  // Persisted fresh re-run race report that captured the regression result.
  rerunReportId?: string
}

export type CaseSource = { sessionId?: string; messageId?: string; eventId?: string }

export type RaceCaseSource = {
  reportId: string
  outcomeId: string
  modelId: string
  provider: string
  model: string
  inputHash: string
  caseKey?: string
}

export type CaseFields = Pick<BadCase, 'expected' | 'cause' | 'owner' | 'outcome' | 'notes' | 'status'>

// A promoted case only duplicates its formal test while both still describe the same check.
export function sameSample(test: Evaluation, item: BadCase) {
  return test.agentId === item.agentId && test.text === item.text && test.expected === item.expected
}

export const caseEvaluationId = (item: BadCase) => item.evaluationId ?? 'bc-' + item.id

type CaseSuite = { evaluations: Evaluation[]; badCases?: BadCase[]; sessions?: Session[] }

// Do not double-count the same original turn collected through two different
// routes. Distinct turns with identical text can have different slot histories.
// Keep independently edited inputs and expectations as separate checks.
export function coveredCases(state: CaseSuite) {
  const matches = new Map<string, string>()
  if (!state.badCases?.length) return matches
  const promoted = new Map(state.badCases.map((item) => [caseEvaluationId(item), item]))
  const byTurn = new Map<string, BadCase>()
  const key = (sessionId: string, messageId: string) => JSON.stringify([sessionId, messageId])
  for (const item of state.badCases)
    if (item.sessionId && item.messageId) byTurn.set(key(item.sessionId, item.messageId), item)
  let legacy: Map<string, string | undefined> | undefined
  for (const test of state.evaluations) {
    let item = promoted.get(test.id)
    const origin = test.origin
    if (!item && origin?.kind === 'turn') {
      let id = origin.sessionId
      if (id === undefined && state.sessions) {
        if (!legacy) {
          legacy = new Map()
          for (const session of state.sessions)
            for (const message of session.messages)
              legacy.set(message.id, legacy.has(message.id) ? undefined : session.id)
        }
        id = legacy.get(origin.messageId)
      }
      if (id) item = byTurn.get(key(id, origin.messageId))
    }
    if (item && sameSample(test, item)) matches.set(test.id, item.id)
  }
  return matches
}

export function additionalBadCases(state: CaseSuite) {
  const covered = new Set(coveredCases(state).values())
  return (state.badCases ?? []).filter((item) => item.expected.trim() && !covered.has(item.id))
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
