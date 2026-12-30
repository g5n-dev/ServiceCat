import type { EventRecord, Session, State } from './shared.ts'
import {
  discardedModel,
  modelAudit,
  modelIdentity,
  modelResult,
  reflexReceipt,
  auxiliaryReceipt,
} from './modelEvents.ts'
import { buildTurns, type Turn } from './turns.ts'
import { tokenCounts, type TokenField } from './usage.ts'

export type ApmTurn = {
  id: string
  turn?: Turn
  events: EventRecord[]
  at: number
}

export type ApmKind = 'asr' | 'input' | 'intent' | 'policy' | 'tool' | 'model' | 'reply' | 'tts' | 'interrupt'
export type ApmNode = {
  id: string
  kind: ApmKind
  events: EventRecord[]
  parents: ApmNode[]
  stopped?: boolean
  depth: number
}

export function sessionTraces(state: Pick<State, 'events' | 'tasks'>, session: Session) {
  const events = state.events.filter((e) => e.sessionId === session.id)
  const turns = buildTurns({
    sessions: [session],
    events,
    tasks: state.tasks.filter((t) => t.sessionId === session.id),
  })
  const bound = new Set(turns.flatMap((t) => t.events.map((e) => e.id)))
  const groups: ApmTurn[] = turns.map((turn) => ({
    id: turn.input.id,
    turn,
    at: turn.input.createdAt,
    events: turn.events,
  }))
  // A failed ASR request never creates a user message. Keep it inspectable
  // under its own trace instead of attributing it to the previous speaker.
  const unbound = new Map<string, ApmTurn>()
  for (const e of events) {
    if (bound.has(e.id) || !/^(audio\.speech|asr\.|model\.|tts\.|execution\.|response\.)/.test(e.type))
      continue
    const group = unbound.get(e.traceId) ?? {
      id: 'trace-' + e.traceId,
      at: e.time,
      events: [] as EventRecord[],
    }
    group.events.push(e)
    unbound.set(e.traceId, group)
  }
  groups.push(...unbound.values())
  return groups.sort((a, b) => b.at - a.at)
}

export function ms(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

// Audit entries may follow a terminal result. A previous attempt's timing
// never describes a later result, even if that result has no recorded time.
function outcome(node: ApmNode) {
  return (
    node.events.findLast((e) => !modelAudit(e) && !['task.control', 'capability.matched'].includes(e.type)) ??
    node.events.at(-1)!
  )
}
export function durationOf(node: ApmNode) {
  const end = outcome(node)
  if (modelAudit(end) || end.type === 'model.first_token' || end.type.startsWith('asr.preview')) return
  return ms(end.data.durationMs) ?? ms(end.data.latencyMs)
}

export function modelDetails(node: ApmNode) {
  const result = node.events.findLast((e) => modelResult(e) || auxiliaryReceipt(e))
  const start = node.events.find((e) => !modelAudit(e) && (e.data.model || e.data.modelId))
  const decision = node.events.findLast((e) => e.type === 'model.arbitrated')
  return {
    ...modelIdentity(start, result, decision),
    done: result?.type === 'model.completed' ? result : undefined,
  }
}
// execution.* durationMs includes queueing, retries and approval delays.
// Only measure the last dispatch when both timestamps survived retention.
export function attemptDuration(node: ApmNode) {
  const end = outcome(node)
  if (
    node.kind !== 'tool' ||
    !['execution.completed', 'execution.failed', 'execution.uncertain'].includes(end.type)
  )
    return
  const start = node.events
    .slice(0, node.events.indexOf(end))
    .findLast((e) => e.type.startsWith('execution.'))
  if (start?.type === 'execution.dispatched') return ms(end.time - start.time)
}

export const failureEvent = (e: EventRecord) =>
  /(?:\.failed|\.overloaded|\.uncertain|\.simulation_failed)$/.test(e.type) || e.data.status === 'blocked'

export function nodeState(node: ApmNode) {
  const last = outcome(node)
  if (failureEvent(last)) return 'error'
  if (
    node.stopped ||
    node.kind === 'interrupt' ||
    last.type.endsWith('.cancelled') ||
    (last.type === 'task.control' && last.data.action === 'cancel')
  )
    return 'interrupted'
  if (last.type.endsWith('.simulated')) return 'simulated'
  if (node.kind === 'model' && !modelResult(last) && !auxiliaryReceipt(last)) return 'pending'
  if (node.kind === 'tool' && !['execution.completed', 'execution.recovered'].includes(last.type))
    return 'pending'
  if (node.kind === 'asr' && !node.events.some((e) => e.type === 'asr.completed')) return 'pending'
  return 'ok'
}

export function modelStats(events: EventRecord[]) {
  let input = 0,
    output = 0,
    total = 0,
    inputs = 0,
    outputs = 0,
    totals = 0,
    completed = 0,
    discarded = 0,
    failed = 0
  const first: number[] = []
  const estimated = new Set<TokenField>()
  for (const e of events) {
    if (e.type === 'model.failed') failed++
    if (e.type === 'model.first_token' && ms(e.data.durationMs) !== undefined)
      first.push(Number(e.data.durationMs))
    if (e.type !== 'model.completed') continue
    if (discardedModel(e)) discarded++
    else completed++
    const t = tokenCounts(e)
    // A local split of a reported total only affects the two components.
    // Carry an estimate into the total when it actually contributed to it.
    for (const key of t.estimated ?? []) {
      if (t[key] === null) continue
      estimated.add(key)
      if (t.total === null) estimated.add('total')
    }
    if (t.input !== null) {
      input += t.input
      inputs++
    }
    if (t.output !== null) {
      output += t.output
      outputs++
    }
    if (t.total !== null) {
      total += t.total
      totals++
    } else total += (t.input ?? 0) + (t.output ?? 0)
  }
  first.sort((a, b) => a - b)
  return {
    completed,
    ...(discarded && { discarded }),
    failed,
    total: totals || inputs || outputs ? total : null,
    input: inputs ? input : null,
    output: outputs ? output : null,
    totals,
    inputs,
    outputs,
    ...(estimated.size && { estimated: [...estimated] }),
    first: first[Math.ceil(first.length / 2) - 1] as number | undefined,
  }
}

// Each edge points to an already observed predecessor. Independent intents
// fan out. Only explicit parent/dependency references link sibling branches.
// A reply joins the current frontier, never an approval arriving afterwards.
export function turnDag(group: ApmTurn) {
  const nodes: ApmNode[] = []
  const frontier = new Set<ApmNode>()
  const branches = new Map<string, ApmNode>()
  const tasks = new Map<string, ApmNode>()
  const models = new Map<string, ApmNode>()
  const finished = new Map<string, ApmNode>()
  let input: ApmNode | undefined, asr: ApmNode | undefined, reply: ApmNode | undefined
  const jobs = new Map(group.turn?.jobs.map((j) => [j.id, j]))
  const add = (kind: ApmKind, e: EventRecord, from: (ApmNode | undefined)[]) => {
    const parents = [...new Set(from.filter((n): n is ApmNode => !!n))]
    const node = {
      id: e.id,
      kind,
      events: [e],
      parents,
      depth: parents.length ? Math.max(...parents.map((p) => p.depth)) + 1 : 0,
    }
    for (const p of parents) frontier.delete(p)
    frontier.add(node)
    nodes.push(node)
    return node
  }
  for (const e of group.events) {
    const type = e.type
    const branch = e.intentId || ''
    if (type.startsWith('asr.') || type === 'audio.speech.started') {
      if (asr) asr.events.push(e)
      else asr = add('asr', e, [])
    } else if (['message.received', 'message.user', 'interaction.backchannel'].includes(type)) {
      input = add('input', e, [asr])
    } else if (type === 'intent.recognized') {
      const parent = branches.get(String(e.data.parentIntentId ?? ''))
      branches.set(branch, add('intent', e, [parent ?? input ?? asr]))
    } else if (type === 'policy.evaluated' || type === 'planning.failed') {
      branches.set(branch, add('policy', e, [branches.get(branch) ?? input]))
    } else if (type === 'capability.matched') {
      branches.get(branch)?.events.push(e)
    } else if (type.startsWith('execution.') || type === 'task.control') {
      const id = e.taskId ?? e.id
      const existing = tasks.get(id)
      const depends = String(e.data.dependsOn ?? jobs.get(id)?.dependsOn ?? '')
      if (existing && (!reply || existing.depth > reply.depth)) existing.events.push(e)
      else {
        const node = add(
          'tool',
          e,
          existing
            ? [existing, reply, tasks.get(depends)]
            : [branches.get(branch) ?? input, tasks.get(depends)],
        )
        tasks.set(id, node)
      }
    } else if (reflexReceipt(e)) {
      // A parallel classifier has a separate receipt. It never terminates
      // the active planner or inherits its first-token measurement.
      const planner = models.get(branch || e.traceId)
      add('model', e, planner?.parents ?? [branches.get(branch) ?? input])
    } else if (type.startsWith('model.')) {
      const key = branch || e.traceId
      // Decision metadata and discarded receipts belong to the same call.
      // Keep a late audit on its original node without reviving the call.
      const audit = modelAudit(e)
      const current = models.get(key) ?? (audit ? finished.get(key) : undefined)
      if (type === 'model.started' || !current) models.set(key, add('model', e, [...frontier]))
      else current.events.push(e)
      if (!audit && type !== 'model.started' && type !== 'model.first_token') {
        finished.set(key, models.get(key)!)
        models.delete(key)
      }
    } else if (type === 'response.generated') {
      reply = add('reply', e, [...frontier])
    } else if (type.startsWith('tts.')) {
      add('tts', e, [reply])
    } else if (type === 'runtime.interrupted' || type === 'runtime.recovered') {
      if (e.data.generation === true) {
        for (const [key, active] of models) {
          active.stopped = true
          finished.set(key, active)
        }
        models.clear()
      }
      add('interrupt', e, [...frontier])
    }
  }
  return nodes
}
