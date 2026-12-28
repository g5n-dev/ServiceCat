import type { Session, State, Task } from '../shared.ts'
import { projectStaffTasks } from './access.ts'
import { choiceEligible } from './withdrawalChoice.ts'
import type { Changes } from './store.ts'

// Compare only staff-only annotations derived from other journal rows.
// Job updates themselves are unconditionally delivered, even on retries.
function annotation(t: Task) {
  const q = t.withdrawalChoice
  if (
    !q &&
    !t.withdrawalChoiceVersion &&
    !t.feeAuthorizationWithdrawn &&
    !t.feeAuthorizationUnverified &&
    !t.refundApplicationWithdrawn
  )
    return ''
  return JSON.stringify([
    t.withdrawalChoiceVersion,
    q?.messageId,
    q?.at,
    q?.unrecognized,
    q?.human,
    q?.previous?.messageId,
    q?.previous?.at,
    q?.previous?.answer?.messageId,
    q?.previous?.answer?.at,
    q?.answer?.messageId,
    q?.answer?.at,
    t.feeAuthorizationWithdrawn,
    t.feeAuthorizationUnverified,
    t.refundApplicationWithdrawn,
    t.refundWithdrawalSource?.messageId,
    t.refundWithdrawalSource?.at,
  ])
}

// One index per workspace with active reviewers. Remember only immutable
// IDs and last published annotations. Re-read jobs, eligibility and the
// current transcript on every relevant change. Never reuse a verdict.
export function choiceStream(store: {
  getTask?: (id: string) => Task | undefined
  getSession: (id: string) => Session | undefined
}) {
  const visible = new Map<string, Map<string, string | null>>()

  function project(state: State, change: Changes | undefined, joining: boolean) {
    if (!change && !joining) visible.clear()
    const explicit = new Set<string>()
    let delta = change
    if (change) {
      const tasks = [...change.tasks]
      const affected = new Set(change.sessions.map((s) => s.id))
      for (const task of tasks) {
        explicit.add(task.id)
        affected.add(task.sessionId)
      }
      let fallback: Map<string, Task> | undefined
      const sessions: Session[] = []
      for (const id of affected) {
        const session = store.getSession(id)
        if (!session) {
          visible.delete(id)
          continue
        }
        sessions.push(session)
        const ids = visible.get(session.id)
        if (!ids) continue
        for (const key of ids.keys()) {
          if (explicit.has(key)) continue
          const t = store.getTask
            ? store.getTask(key)
            : (fallback ??= new Map(state.tasks.map((row) => [row.id, row]))).get(key)
          if (!t || t.id !== key || t.sessionId !== session.id) ids.delete(key)
          else tasks.push(t)
        }
        if (!ids.size) visible.delete(session.id)
      }
      // Resolve these exact jobs. The snapshot projector normally expands
      // changed sessions to all historical siblings, already included here.
      if (!tasks.length) return tasks
      // Both annotation passes resolve owners within their own session.
      // Keep the complete task ledger for authorization timeline checks.
      state = { ...state, sessions }
      delta = { ...change, tasks, sessions: [] }
    }
    const rows = projectStaffTasks(state, delta)
    return rows.filter((t) => {
      let ids = visible.get(t.sessionId)
      const prior = ids?.get(t.id)
      if (!choiceEligible(t)) {
        if (!joining && ids?.delete(t.id) && !ids.size) visible.delete(t.sessionId)
        return true
      }
      if (!ids) {
        ids = new Map()
        visible.set(t.sessionId, ids)
      }
      const next = annotation(t)
      // A reconnect can see an intermediate state in the 32ms batch.
      // Subsequent deltas must converge both old and new connections.
      ids.set(t.id, joining && prior !== next ? null : next)
      return !change || explicit.has(t.id) || next !== prior
    })
  }

  // Admin and operator frames may use different roots, but always
  // evaluate the same task rows synchronously within a broadcast.
  return (joining = false) => {
    let current: Task[] | undefined
    return (state: State, change?: Changes) => (current ??= project(state, change, joining))
  }
}
