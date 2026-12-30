import type { State, Session, EventRecord, Intent, Message, Task } from './shared.ts'
import type { BadCase } from './badcases.ts'

export type Turn = {
  session: Session
  input: Message
  ordinal: number
  responses: Message[]
  intents: Intent[]
  jobs: Task[]
  events: EventRecord[]
  issue?: BadCase
  review?: import('./shared.ts').TurnReview
  traceId?: string
  latency?: number
  firstToken?: number
}
// Messages outlive the event window. Older sessions may only have the
// generation event. A playback stop alone never marks a completed answer.
export function interruptedTurn(t: Turn) {
  return (
    t.input.caseInfo?.interrupted === true ||
    t.input.interrupted === true ||
    t.responses.some((m) => m.interrupted === true) ||
    t.events.some(
      (e) =>
        (e.type === 'runtime.interrupted' || e.type === 'runtime.recovered') &&
        e.data.generation === true &&
        (e.data.turnId === undefined || e.data.turnId === t.input.id),
    )
  )
}
// Explicit replays are useful trace evidence, but are outside the original turn.
export const manualSynthesis = (e: EventRecord) => e.type.startsWith('tts.') && e.data.manual === true
export const turnFailure = (e: EventRecord) => e.type.endsWith('.failed') && !manualSynthesis(e)
export const turnStatus = (t: Turn) => {
  if (t.jobs.some((j) => j.status === 'uncertain') || t.intents.some((i) => i.status === 'uncertain'))
    return '待核实'
  if (
    t.input.caseInfo?.model?.failed ||
    t.jobs.some((j) => j.status === 'failed') ||
    t.intents.some((i) => i.status === 'failed') ||
    t.events.some((e) => turnFailure(e) || e.type === 'model.simulation_failed')
  )
    return '异常'
  if (t.jobs.some((j) => j.status === 'waiting_approval')) return '待审批'
  if (t.intents.some((i) => i.status === 'partial')) return '部分完成'
  if (t.intents.some((i) => i.status === 'blocked')) return '已拦截'
  if (interruptedTurn(t)) return '已打断'
  if (t.input.caseInfo?.playbackPause) return '暂停播报'
  if (t.input.caseInfo?.backchannel || t.events.some((e) => e.type === 'interaction.backchannel'))
    return '短回应'
  if (t.responses.some((r) => r.streaming)) return '生成中'
  const speech = t.input.caseInfo?.recognition?.decision
  if (speech === 'low' || speech === 'conflict') return '待补充'
  if (t.intents.some((i) => i.status === 'unknown')) return '未匹配'
  if (t.intents.some((i) => i.status === 'missing')) return '待补充'
  if (t.responses.length || t.latency !== undefined) return '已回复'
  return '暂无回复'
}
export const problemTurn = (t: Turn) =>
  ['待核实', '部分完成', '异常', '已拦截', '未匹配', '已打断', '暂无回复'].includes(turnStatus(t))
export function percentile(turns: Turn[], p: number) {
  const samples = turns.flatMap((t) => (t.latency === undefined ? [] : [t.latency])).sort((a, b) => a - b)
  return samples[Math.ceil(samples.length * p) - 1] as number | undefined
}
// The input message is the durable boundary. Correlate using references rather
// than timestamps: approval and playback may finish after the next turn.
export function buildTurns(state: Pick<State, 'sessions' | 'tasks' | 'events' | 'badCases'>) {
  const out: Turn[] = []
  const inputs = new Map<string, Turn>(),
    byIntent = new Map<string, Turn>(),
    byTask = new Map<string, Turn>(),
    byTrace = new Map<string, Turn>()
  const demo = new Map<string, Turn>()
  const key = (sid: string, id: unknown) => sid + '/' + id
  for (const session of state.sessions) {
    let ordinal = 0,
      latest: Turn | undefined
    for (const input of session.messages) {
      if (input.role === 'user') {
        const t: Turn = {
          session,
          input,
          ordinal: ++ordinal,
          review: session.turnReviews?.[input.id],
          ...(input.caseInfo?.latency !== undefined && { latency: input.caseInfo.latency }),
          ...(input.caseInfo?.firstToken !== undefined && { firstToken: input.caseInfo.firstToken }),
          intents: [],
          responses: [],
          events: [],
          jobs: [],
        }
        inputs.set(key(session.id, input.id), t)
        out.push(t)
        latest = t
        if (session.demo && !input.turnId) demo.set(session.id, t)
      } else {
        const origin = input.turnId
          ? inputs.get(key(session.id, input.turnId))
          : input.role === 'system'
            ? undefined
            : latest
        if (origin) origin.responses.push(input)
      }
    }
    for (const intent of session.intents) {
      const t = intent.messageId
        ? inputs.get(key(session.id, intent.messageId))
        : session.demo && intent.id.startsWith('intent-SC-')
          ? demo.get(session.id)
          : undefined
      if (t) {
        t.intents.push(intent)
        byIntent.set(key(session.id, intent.id), t)
      }
    }
  }
  for (const job of state.tasks) {
    const t = byIntent.get(key(job.sessionId, job.intentId))
    if (t && t.session.id === job.sessionId) {
      t.jobs.push(job)
      byTask.set(key(job.sessionId, job.id), t)
    }
  }
  for (const e of state.events) {
    if (!['message.received', 'message.user', 'interaction.backchannel'].includes(e.type)) continue
    const t =
      inputs.get(key(e.sessionId, e.data.messageId)) ||
      (!e.data.messageId && e.type === 'message.received' ? demo.get(e.sessionId) : undefined)
    if (!t) continue
    t.traceId = e.traceId
    byTrace.set(key(e.sessionId, e.traceId), t)
  }
  for (const e of state.events) {
    if (!e.sessionId || e.type.startsWith('session.') || e.type === 'audio.configured') continue
    const t =
      (e.taskId && byTask.get(key(e.sessionId, e.taskId))) ||
      (e.intentId && byIntent.get(key(e.sessionId, e.intentId))) ||
      inputs.get(key(e.sessionId, e.data.turnId)) ||
      byTrace.get(key(e.sessionId, e.traceId))
    if (!t || t.session.id !== e.sessionId) continue
    t.events.push(e)
    if (!t.traceId) t.traceId = e.traceId
    if (e.type === 'response.generated' && typeof e.data.durationMs === 'number')
      t.latency = e.data.durationMs
    if (e.type === 'model.first_token' && typeof e.data.durationMs === 'number')
      t.firstToken = e.data.durationMs
  }
  for (const item of state.badCases || []) {
    const turn = item.sessionId && inputs.get(key(item.sessionId, item.messageId))
    if (turn) turn.issue = item
  }
  return out.sort((a, b) => b.input.createdAt - a.input.createdAt || b.ordinal - a.ordinal)
}
