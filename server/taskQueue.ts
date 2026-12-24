import type { State } from '../shared.ts'
import { effectivePolicy } from './intent.ts'

// This queue owns only start order and concurrency. The scheduler decides
// when dependencies, wait times and approvals allow an item into the queue.
export function taskQueue<Job extends { id: string; agentId?: string }>(
  state: State,
  byId: ReadonlyMap<string, Job>,
  workers: ReadonlyMap<string, AbortController>,
) {
  const waiting = new Set<Job>()
  const counts = new Map<string | undefined, number>()

  function remove(job: Job) {
    if (!waiting.delete(job)) return
    const count = counts.get(job.agentId)!
    if (count === 1) counts.delete(job.agentId)
    else counts.set(job.agentId, count - 1)
  }

  function add(job: Job) {
    if (waiting.has(job)) return
    waiting.add(job)
    counts.set(job.agentId, (counts.get(job.agentId) ?? 0) + 1)
  }

  function drain(blocked: (job: Job) => boolean, start: (job: Job) => void) {
    // A scoped policy and the default policy have separate quotas within
    // the existing shared pool. Recount live workers after any policy edits.
    const { agentId, maxConcurrent } = state.policy
    const fallback = agentId ? effectivePolicy(state, '').maxConcurrent : 0
    const ceiling = Math.max(maxConcurrent, fallback)
    let scoped = 0
    if (agentId) for (const id of workers.keys()) if (byId.get(id)?.agentId === agentId) scoped++
    for (const job of waiting) {
      if (workers.size >= ceiling) break
      if (
        agentId &&
        (job.agentId === agentId ? scoped >= maxConcurrent : workers.size - scoped >= fallback)
      ) {
        // Avoid rescanning an entire saturated queue for every completion.
        if (counts.size === 1 || !counts.has(agentId)) break
        continue
      }
      if (blocked(job)) continue
      remove(job)
      start(job)
      // start registers workers before yielding. Synchronous jobs have
      // already released their worker by the time it returns.
      if (agentId && job.agentId === agentId && workers.has(job.id)) scoped++
    }
  }

  return {
    add,
    remove,
    drain,
    get size() {
      return waiting.size
    },
  }
}
