import { isWrite } from '../capabilityRules.ts'
import type { Session, State } from '../shared.ts'
import { agentAnswer, resolveAnswer, unconfirmedAnswer } from './knowledgeQuery.ts'
import { orderAction } from './taskPlan.ts'
import type { KnowledgeContext } from './taskReply.ts'
import type { Job } from './taskState.ts'
import type { Preparation } from './turnPrefetch.ts'

// Only the built-in executor owns local order mutations and approved human
// handoff. It runs inside the scheduler's existing transaction.
export function sessionOrders(state: State, session: Session) {
  if (!session.simulation?.sandbox) return state.orders
  return (session.sandboxOrders ??= structuredClone(state.orders ?? []))
}

export function builtin(
  { state, search, promptFilter }: KnowledgeContext & { state: State },
  session: Session,
  job: Job,
  read?: Preparation,
) {
  const id = job.capabilityId
  if (id === 'human.transfer') {
    if (session.status === 'active') session.status = 'human'
    return { message: session.status === 'human' ? '已转交人工客服。' : '会话已关闭或暂停，未能转接。' }
  }
  if (id === 'knowledge.query') {
    const { hit, needsReview, semanticReview } = resolveAnswer(search, String(job.input.text))
    if (needsReview)
      return {
        message: unconfirmedAnswer,
        knowledgeNeedsReview: true,
        ...(semanticReview && { semanticReview }),
      }
    if (hit)
      return {
        message: hit.passage,
        source: { title: hit.title, scope: hit.scope },
        documentId: hit.id,
        ...(hit.semantic && { semantic: hit.semantic }),
        ...(hit.entityId && { documentEntityId: hit.entityId }),
        ...(hit.liveRevision && { documentRevision: hit.liveRevision }),
      }
    // Very short questions may select a note even when document relevance
    // is insufficient. Check the answer itself before the task is persisted.
    const cached = read?.value.kind === 'note' ? read.value.note : undefined
    if (read && cached) read.used = true
    const note =
      cached ??
      agentAnswer(String(job.input.text), state.agents.find((a) => a.id === session.agentId)?.knowledge || '')
    if (note && promptFilter && promptFilter().filterCopies(note) !== note)
      return { message: unconfirmedAnswer, knowledgeNeedsReview: true }
    return { message: note || '暂时没有找到匹配的资料。请补充具体问题，或转接人工客服。' }
  }
  if (read?.value.kind === 'order') {
    if (job.sandbox) sessionOrders(state, session)
    read.used = true
    return read.value.result
  }
  // Replace the private snapshot before a write so commitTask's shallow session
  // checkpoint can restore it without touching the workspace order book.
  if (job.sandbox && isWrite(id))
    session.sandboxOrders = structuredClone(session.sandboxOrders ?? state.orders ?? [])
  return orderAction(sessionOrders(state, session), job)
}
