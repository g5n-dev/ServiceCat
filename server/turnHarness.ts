import type { Intent, Policy, Session, State } from '../shared.ts'
import type { TurnCaseInfo } from '../conversation.ts'
import type { Plan } from './intentPlan.ts'
import type { createTasks } from './tasks.ts'
import { directStep, draftCache, prefetch, canPreviewWaitingOrder, type VoiceRead } from './turnPrefetch.ts'
import { closeHistory, elapsed, firstDispatch, record } from './turnTrace.ts'

type Executor = Pick<ReturnType<typeof createTasks>, 'create' | 'wait'>
type Group = { plan: Plan; jobs: ReturnType<Executor['create']> }
type Snapshot = () => NonNullable<TurnCaseInfo['dispatch']>

// One instance per workspace. Only descriptors leave the harness. A preview
// can borrow local reads, but it has no path to the executor or the vault.
export function turnHarness(state: State, executor: Executor) {
  const drafts = draftCache()
  const pending = new Map<Session, { id: string; snapshot: Snapshot }>()

  function preview(session: Session, policy: Policy, plans: Plan[], text: string, previous?: Intent) {
    const { reads, trace } = prefetch(
      state,
      policy,
      session,
      plans,
      text,
      'partial',
      previous?.preloads,
      drafts.peek(previous),
    )
    const value = reads.get(plans[0])?.value
    const first = plans[0]
    let order = value?.kind === 'order' ? { ...value.preview } : undefined
    if (!order && canPreviewWaitingOrder(state, policy, plans, text)) {
      const rows = session.simulation?.sandbox ? (session.sandboxOrders ?? state.orders) : state.orders
      const current = rows?.find((item) => item.id === first.intent.entities.orderId)
      if (current) order = { orderId: current.id, status: current.status }
    }
    return {
      trace,
      order,
      // A rejected session write must leave the previous revision usable.
      committed() {
        drafts.remove(previous)
        drafts.save(plans[0].intent, reads.values())
      },
    }
  }

  function begin(
    session: Session,
    policy: Policy,
    plans: Plan[],
    text: string,
    previous: Intent | undefined,
    started: number,
    planTime: number,
    voiceRead?: VoiceRead,
  ) {
    const { reads, trace } = prefetch(
      state,
      policy,
      session,
      plans,
      text,
      'final',
      previous ? previous.preloads : voiceRead?.trace,
      previous ? drafts.remove(previous) : voiceRead && [voiceRead.read],
    )
    const empty = {
      direct: 0,
      prepared: reads.size,
      reused: 0,
      partial: 0,
      bound: 0,
      planMs: elapsed(started),
    }
    function summarize(groups: Group[]) {
      const result = { ...empty, ...closeHistory(trace) }
      for (const read of reads.values()) {
        if (!read.used) continue
        const index = trace.calls.indexOf(read.call)
        if (index >= 0) result.calls[index] = { ...read.call, outcome: 'reused' }
        if (read.value.kind === 'binding') result.bound++
        else {
          result.reused++
          if (read.partial) result.partial++
        }
      }
      for (const {
        plan,
        jobs: [job],
      } of groups) {
        if (!directStep(plan) || !job?.firstDispatchedAt || job.approval) continue
        record(result, firstDispatch(job, plan.intent.revision, planTime))
        result.direct++
      }
      return result
    }
    return {
      initial: { ...empty, ...trace },
      candidates: plans.filter(directStep).length,
      create(plan: Plan): Group {
        const jobs = executor.create(session, plan, plan.inputText || text, reads, plans.length > 1)
        const read = reads.get(plan)
        if (read) {
          if (read.value.kind === 'binding') record(trace, read.call)
          if (jobs.length) read.call.taskId = jobs[0].id
        }
        return { plan, jobs }
      },
      track(groups: Group[], id: string) {
        const scheduled = groups.flatMap((g) => g.jobs)
        const scope = { id, snapshot: () => summarize(groups) }
        if (scheduled.length) pending.set(session, scope)
        return {
          wait: (signal: AbortSignal) => (scheduled.length ? executor.wait(scheduled, signal) : undefined),
          snapshot: scope.snapshot,
          close() {
            if (pending.get(session) === scope) pending.delete(session)
            reads.clear()
          },
        }
      },
    }
  }
  return {
    preview,
    begin,
    discard: drafts.remove,
    snapshot(session: Session, id: string) {
      const scope = pending.get(session)
      if (scope?.id === id) return scope.snapshot()
    },
    close() {
      drafts.clear()
      pending.clear()
    },
  }
}
