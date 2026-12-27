import type { Session, State, Task } from '../shared.ts'
import { withdrawalAnswer } from './withdrawalAnswer.ts'
import { humanWithdrawalIndex, possibleHumanWithdrawal } from './humanWithdrawal.ts'
import { previousInput } from './turnResume.ts'

type Choice = Pick<Task, 'withdrawalChoice' | 'withdrawalChoiceVersion'>

function isInput(m: Session['messages'][number]) {
  return m.role === 'user' && !m.phoneControl && !m.caseInfo?.backchannel && !m.caseInfo?.playbackPause
}

// Freeze only the server-derived links, never client text or a split
// version token. The two sources may coexist on an in-flight order.
export function reviewedDispute(session: Session, choice: Choice | undefined) {
  const ref = choice?.withdrawalChoice
  if (!ref?.human) return
  const latest = session.messages.findLast(isInput)
  return {
    messageId: ref.messageId,
    at: ref.at,
    ...(latest && latest.id !== ref.messageId && { latestMessageId: latest.id }),
    ...(ref.previous && { previous: ref.previous }),
  }
}

// This is a warning about an unresolved question, never evidence of a
// cancellation. Derive it from the same journal boundary as the planner.
// Retain the closed version so an old dialog cannot survive open -> closed.
function choices(session: Session) {
  const result = new Map<string, Choice>()
  // Preserve unresolved imports across side questions and renewed
  // selections. A resolution is scoped to the exact missed reply.
  let reviews: Map<string, NonNullable<Task['withdrawalChoice']>> | undefined
  const last = session.awaitingAiTurn ? undefined : previousInput(session)
  let manual: ReturnType<typeof humanWithdrawalIndex> | undefined
  let latest: string | undefined
  let unknown: Set<string | undefined> | undefined
  let orders: Map<string, string> | undefined
  let prior: { legacy: boolean; ids: string[]; source: { messageId: string; at: number } } | undefined
  for (let n = 0; n < session.messages.length; n++) {
    const m = session.messages[n]
    const q = m.caseInfo?.orderClarification
    if (!isInput(m)) continue
    latest = m.id
    if (m.caseInfo?.humanOnly) {
      if (possibleHumanWithdrawal(m.text, !!prior)) {
        manual ??= humanWithdrawalIndex(session)
        for (const id of manual(m, n, prior?.ids)) {
          const old = reviews?.get(id)
          const previous: NonNullable<Task['withdrawalChoice']>['previous'] = old?.human
            ? old.previous
            : (old ?? (prior?.ids.includes(id) ? prior.source : undefined))
          ;(reviews ??= new Map()).set(id, {
            human: true,
            messageId: m.id,
            at: m.createdAt,
            ...(previous && {
              previous: {
                messageId: previous.messageId,
                at: previous.at,
                ...(previous.answer && { answer: previous.answer }),
              },
            }),
          })
        }
      }
      prior = undefined
      continue
    }
    const single = m.caseInfo?.retainedWithdrawal
    const retained = single ? [single] : m.caseInfo?.retainedWithdrawals
    // Resolve all members against their original disputes before clearing
    // any. A malformed or stale multi-link cannot suppress a live warning.
    if (
      reviews &&
      Array.isArray(retained) &&
      retained.length &&
      retained.length <= 2 &&
      new Set(retained.map((ref) => ref?.intentId)).size === retained.length &&
      retained.every((ref) => {
        const review = reviews?.get(ref?.intentId)
        return (
          !!ref?.answerId && (review?.human ? review.messageId : review?.answer?.messageId) === ref.answerId
        )
      })
    ) {
      for (const { intentId } of retained) {
        reviews.delete(intentId)
        result.set(intentId, { withdrawalChoiceVersion: 'retained:' + m.id })
      }
    }
    if (q?.kind !== 'withdraw' || !q.intentIds?.length) {
      // Older planners sometimes stored a clear number as an unknown
      // turn. Expose that gap only for the matching original owner.
      // No historical task, receipt or authority is rewritten.
      if (prior?.legacy && !m.caseInfo?.aiResumed) {
        const answer = withdrawalAnswer(m.text, [])
        if (answer) {
          unknown ??= new Set(
            session.intents
              .filter((i) => i.type === 'unknown' && ['unknown', 'blocked'].includes(i.status))
              .map((i) => i.messageId),
          )
          if (unknown.has(m.id)) {
            orders ??= new Map(session.intents.map((i) => [i.id, i.entities.orderId]))
            for (const id of prior.ids) {
              if (orders.get(id) === answer.id)
                (reviews ??= new Map()).set(id, {
                  ...prior.source,
                  unrecognized: true,
                  answer: { messageId: m.id, at: m.createdAt },
                })
            }
          }
        }
      }
      prior = undefined
      continue
    }
    // Before sourceId was recorded, an unrelated question or an incorrect
    // number could copy the same selection onto the next turn.
    const same =
      prior && prior.ids.length === q.intentIds.length && q.intentIds.every((id, n) => id === prior?.ids[n])
    const carried = q.sourceId
      ? q.sourceId !== m.id
      : !/撤回|撤销|别再办|不要再办|不办|取消|不退|withdraw/i.test(m.text)
    // A broken source reference should still warn staff, without
    // presenting a follow-up question as the original withdrawal.
    const source: { messageId: string; at: number } =
      carried && same && prior && (!q.sourceId || q.sourceId === prior.source.messageId)
        ? prior.source
        : { messageId: carried && q.sourceId ? '' : m.id, at: m.createdAt }
    prior = { ids: q.intentIds, source, legacy: !q.sourceId }

    const choice =
      m === last
        ? { withdrawalChoiceVersion: 'open:' + m.id, withdrawalChoice: source }
        : { withdrawalChoiceVersion: 'closed:' + m.id }
    for (const id of q.intentIds) result.set(id, choice)
  }
  if (reviews)
    for (const [id, review] of reviews) {
      result.set(id, {
        withdrawalChoice: review,
        withdrawalChoiceVersion:
          (review.human ? 'human:' + review.messageId : 'review:' + review.answer!.messageId) + ':' + latest,
      })
    }
  return result
}

function eligible(t: Task) {
  return (
    !t.sandbox &&
    !t.receipt &&
    !t.reconciliation &&
    ((!t.withdrawalRequest && ['waiting_approval', 'paused', 'queued', 'failed'].includes(t.status)) ||
      (!!t.orderOperation && ['running', 'uncertain'].includes(t.status)))
  )
}

// A running/uncertain write has no approval dialog. Only a manual
// dispute needs to remain visible across transport and reconciliation.
function visibleChoice(t: Task, choice?: Choice) {
  if ((t.status === 'running' || t.status === 'uncertain') && !choice?.withdrawalChoice?.human) return
  return choice
}

export function taskChoice(session: Session, t: Task) {
  return eligible(t) && session.id === t.sessionId
    ? visibleChoice(t, choices(session).get(t.intentId))
    : undefined
}

export function choiceVersion(session: Session, t: Task) {
  return taskChoice(session, t)?.withdrawalChoiceVersion ?? null
}

// A message-only delta can change an approval even when no job was
// written. Include affected siblings, including the ones no longer selected.
export function staffChoiceTasks(state: State, tasks: Task[], changed?: Session[]) {
  const bySession = new Map<string, ReturnType<typeof choices>>()
  const candidates = new Set<string>()
  for (const task of tasks) if (eligible(task)) candidates.add(task.sessionId)
  for (const s of changed ?? []) {
    candidates.delete(s.id)
    const index = choices(s)
    if (index.size) bySession.set(s.id, index)
  }
  const rows = changed ? [...tasks] : tasks
  if (changed && bySession.size) {
    const sent = new Set(rows.map((t) => t.id))
    for (const t of state.tasks) {
      if (eligible(t) && !sent.has(t.id) && visibleChoice(t, bySession.get(t.sessionId)?.get(t.intentId)))
        rows.push(t)
    }
  }
  // Task-only patches (pause, retry, etc.) need the same version as
  // the full snapshot, without adding unrelated siblings to the frame.
  if (candidates.size)
    for (const session of state.sessions) {
      if (!candidates.delete(session.id)) continue
      const index = choices(session)
      if (index.size) bySession.set(session.id, index)
      if (!candidates.size) break
    }
  if (!bySession.size) return tasks
  return rows.map((t) => {
    const choice = eligible(t) && visibleChoice(t, bySession.get(t.sessionId)?.get(t.intentId))
    return choice ? { ...t, ...choice } : t
  })
}

export { choices as withdrawalChoices, eligible as choiceEligible }
