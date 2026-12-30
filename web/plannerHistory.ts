import type { Message, Session } from '../shared'
import type { PlanningTrace } from '../planning'

export type PlannerRun = { session: Session; input: Message; trace: PlanningTrace }

export function plannerHistory(sessions: Session[]) {
  const runs: PlannerRun[] = []
  for (const session of sessions) {
    for (const input of session.messages) {
      if (input.role !== 'user' || input.inherited) continue
      const trace = input.caseInfo?.planning
      if (trace?.steps.length) runs.push({ session, input, trace })
    }
  }
  return runs.sort((a, b) => b.trace.start - a.trace.start || b.input.createdAt - a.input.createdAt)
}
export function findRun(runs: PlannerRun[], id?: string, sessionId?: string | null, turnId?: string | null) {
  if (sessionId || turnId)
    return runs.find(
      (r) => r.session.id === sessionId && r.input.id === turnId && (!id || r.trace.profile.id === id),
    )
  return runs.find((r) => !id || r.trace.profile.id === id)
}
// A portable summary excludes prompts, model and tenant identifiers,
// dialogue, raw results and task IDs. Callers may compare step timing locally.
export function plannerReport(trace: PlanningTrace) {
  const { profile, steps, status, source, duration, limit, parallel, timeoutMs } = trace
  return {
    schema: 'servicecat.planner-run.v1',
    version: profile.version,
    status,
    source,
    duration,
    limit,
    parallel,
    timeoutMs,
    strategy: profile.strategy,
    iterations: profile.strategy === 'mcts' ? profile.iterations : undefined,
    replans: profile.replans,
    verification: profile.verification,
    steps: steps.map((s) => ({
      node: s.node,
      round: s.round,
      reason: s.reason,
      status: s.status,
      start: s.start,
      duration: s.duration,
      model: !!s.modelId,
      modelIssue: s.modelIssue,
      receipt: !!s.taskId,
      tools: s.reads?.map((r) => r.tool),
      verdicts: s.verdicts,
      scores: s.scores?.map(({ tool, visits, value }) => ({ tool, visits, value })),
    })),
  }
}
