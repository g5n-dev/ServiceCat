import type { Change } from './intentReading.ts'
import type { Step } from './dialogueTimeline.ts'

export type Finding = {
  step: Step
  label: string
  field?: Change
  span?: { label: string; ms: number }
  reads?: { recorded: number; reused: number; incomplete: boolean }
}

const terminal = new Set([
  'execution.completed',
  'execution.failed',
  'execution.cancelled',
  'execution.uncertain',
])
// Use evidence from one turn, even when another turn finished between the
// initial request and approval. Pair intervals per task and per attempt.
// Never substitute a current job timestamp for a missing historical event.
export function turnFindings(steps: Step[], selected: Step): Finding[] {
  const { input, session } = selected.turn
  const scope = steps.filter((s) => s.turn.session.id === session.id && s.turn.input.id === input.id)
  const dispatch = input.caseInfo?.dispatch
  const partial = dispatch?.calls?.filter((c) => c.phase === 'partial') ?? []
  const result: Finding[] = []
  const waiting = new Map<string, number>()
  const sent = new Map<string, number>()
  const latest = new Map(scope.flatMap((s) => (s.stage === 'tool' && s.job ? [[s.job.id, s] as const] : [])))
  let first = true
  let committed = false
  for (const step of scope) {
    const { stage, at, event, job, point, reading, switched } = step
    const type = event?.type
    if (stage === 'preview' && first && reading?.type) {
      const lead = input.createdAt - at
      const label = input.caseInfo?.previews?.truncated ? '保留的预判' : '首次预判'
      result.push({ step, label, span: lead > 0 ? { label: '提前', ms: lead } : undefined })
      first = false
    } else if (
      stage === 'intent' ||
      switched ||
      step.label === '候选变化' ||
      (stage === 'preview' && !reading?.type)
    ) {
      result.push({ step, label: switched || step.label })
    }
    for (const field of step.changes) {
      if (['已更正', '已移除', '已补齐'].includes(field.kind)) result.push({ step, label: field.kind, field })
      else if (field.kind === '待补充' && stage === 'intent') result.push({ step, label: field.kind, field })
    }
    if (stage === 'intent' && !committed) {
      committed = true
      if (dispatch && (partial.length || dispatch.partial))
        result.push({
          step,
          label: '只读预取',
          reads: { recorded: partial.length, reused: dispatch.partial, incomplete: !!dispatch.dropped },
        })
    }
    if (point?.branch) result.push({ step, label: '条件分支' })
    if (stage === 'control') result.push({ step, label: step.label })
    if (stage !== 'tool' || !job) continue
    const id = job.id
    if (step.gap) {
      waiting.delete(id)
      sent.delete(id)
    }
    if (!type) {
      result.push({ step, label: step.label })
      continue
    }
    let start: number | undefined
    let duration = '调用耗时'
    if (type === 'execution.waiting_approval') {
      waiting.set(id, at)
      sent.delete(id)
    } else if (type === 'execution.approved') {
      duration = '审批等待'
      start = waiting.get(id)
      waiting.delete(id)
    } else if (type === 'execution.dispatched') {
      sent.set(id, at)
      waiting.delete(id)
      // A dispatch is useful on its own while no result is available.
      if (latest.get(id) !== step) continue
    } else if (terminal.has(type)) {
      start = sent.get(id)
      waiting.delete(id)
      sent.delete(id)
    } else {
      if (type === 'execution.approval_invalidated') waiting.delete(id)
      if (type === 'execution.paused' || type === 'execution.retrying') sent.delete(id)
    }
    const span = start !== undefined && at > start ? { label: duration, ms: at - start } : undefined
    result.push({ step, label: step.label, span })
  }
  return result
}
