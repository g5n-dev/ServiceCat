import type { TrainingInput, TaskEvidence, TaskVerdict, TrainingTask } from './training.ts'
import { downlink, interrupted, settled } from './turnSignals.ts'
import type { Turn } from './turns.ts'

// Use customer-message order, not creation timestamps. A trajectory may end
// before the final turn. A single response always refers to one turn only.
type Source = Pick<TrainingInput, 'source' | 'prompt' | 'label'>
function taskTurns(input: Source, turns: readonly Turn[]) {
  const { source, label } = input
  if (!source) return []
  const first = turns.find((t) => t.session.id === source.sessionId && t.input.id === source.messageId)
  if (!first || first.input.inherited || first.input.text.trim() !== input.prompt.trim()) return []
  if (label.kind !== 'trajectory') return [first]
  const count = label.steps.filter((s) => s.role === 'user').length
  const selected = turns
    .filter(
      (t) =>
        t.session.id === source.sessionId && t.ordinal >= first.ordinal && t.ordinal < first.ordinal + count,
    )
    .sort((a, b) => a.ordinal - b.ordinal)
  if (
    selected.length !== count ||
    selected.some((t, i) => t.ordinal !== first.ordinal + i || t.input.inherited) ||
    (label.endMessageId && selected.at(-1)?.input.id !== label.endMessageId)
  )
    return []
  return selected
}

function trace(t: Turn) {
  // Each logical job appears once, even on retry. Use its first dispatch,
  // never the completion time. Undispatched jobs go last in creation order.
  const order = new Map<string, number>()
  for (const e of t.events) {
    if (e.type === 'execution.dispatched' && e.taskId && !order.has(e.taskId)) order.set(e.taskId, order.size)
  }
  const rank = (id: string) => order.get(id) ?? order.size
  const tools = t.jobs
    .slice()
    .reverse()
    .sort((a, b) => rank(a.id) - rank(b.id) || a.createdAt - b.createdAt)
    .map(({ id, capabilityId, status }) => ({ id, capabilityId, status }))
  return { messageId: t.input.id, ordinal: t.ordinal, tvoiceMs: downlink(t) ?? null, tools }
}

function incomplete(t: Turn) {
  if (!settled(t) || interrupted(t)) return true
  if (!t.jobs.length && !t.responses.some((m) => m.role !== 'system')) return true
  const ids = new Set(t.jobs.map((j) => j.id))
  if (t.events.some((e) => e.type.startsWith('execution.') && e.taskId && !ids.has(e.taskId))) return true
  const assigned = new Set(t.jobs.map((j) => j.intentId))
  if (
    t.intents.some(
      (i) =>
        ['executing', 'waiting_approval'].includes(i.status) ||
        (i.status === 'completed' && i.capabilityId && !assigned.has(i.id)),
    )
  )
    return true
  // With more than one job, creation order cannot establish dispatch order
  // if event history has rotated. Leave comparisons unverified.
  if (t.jobs.length > 1) {
    for (const e of t.events) {
      if (e.type !== 'execution.dispatched' || !e.taskId || !ids.delete(e.taskId)) continue
      // A retained retry does not establish where the first dispatch fell
      // relative to other jobs. Only inspect the first visible event per job.
      if (typeof e.data.attempts === 'number' && e.data.attempts > 1) return true
    }
    if (ids.size) return true
  }
  return t.jobs.some((j) => j.status !== 'completed')
}

// A draft can change on every keystroke. The underlying dispatch order and
// gateway measurements depend only on the source, so the UI can reuse them.
export function prepareTask(input: Source, turns: readonly Turn[]) {
  const selected = taskTurns(input, turns)
  if (!selected.length) return
  const evidence = selected.map(trace)
  const jobs = evidence.flatMap((t) => t.tools)
  const failed = jobs.some((j) => j.status === 'failed' || j.status === 'cancelled')
  const incompleteTrace = selected.some(incomplete)
  const candidates = [
    ...new Set(selected.flatMap((t) => t.intents.flatMap((i) => (i.capabilityId ? [i.capabilityId] : [])))),
  ]

  // The reviewer supplies both states explicitly. No state is inferred from a
  // response. Missing downlink measurements do not determine task success.
  function judge(task: TrainingTask): TaskEvidence {
    const matches =
      jobs.length === task.expectedTools.length &&
      jobs.every((job, i) => job.capabilityId === task.expectedTools[i].trim())
    const tools: TaskVerdict = failed
      ? 'fail'
      : incompleteTrace || task.expectedTools.some((id) => !id.trim())
        ? 'unknown'
        : matches
          ? 'pass'
          : 'fail'
    const observed = task.observedState.trim(),
      expected = task.expectedState.trim()
    const state: TaskVerdict = !expected || !observed ? 'unknown' : expected === observed ? 'pass' : 'fail'
    const verdict =
      tools === 'fail' || state === 'fail'
        ? 'fail'
        : tools === 'pass' && state === 'pass' && task.goal.trim()
          ? 'pass'
          : 'unknown'
    return { turns: evidence, tools, state, verdict }
  }
  return { candidates, judge }
}

export function taskEvidence(input: TrainingInput, turns: readonly Turn[]) {
  return input.task ? prepareTask(input, turns)?.judge(input.task) : undefined
}
