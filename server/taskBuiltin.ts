import { feeEvidence, serviceFeeText } from './feeEvidence.ts'
import { isWrite } from '../capabilityRules.ts'
import type { Session, State } from '../shared.ts'
import { references } from './customerContext.ts'
import { agentAnswer, resolveAnswer, unconfirmedAnswer } from './knowledgeQuery.ts'
import { orderAction } from './taskPlan.ts'
import { ToolError } from './connections.ts'
import { handoffIssue } from './voicePolicy.ts'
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
  external?: import('./knowledgeQuery.ts').ExternalResult,
) {
  const id = job.capabilityId
  if (id === 'human.transfer') {
    const issue = handoffIssue(state, session)
    if (issue) throw new ToolError(issue)
    if (session.status === 'active') session.status = 'human'
    return { message: session.status === 'human' ? '已转交人工客服。' : '会话已关闭或暂停，未能转接。' }
  }
  if (id === 'knowledge.query') {
    const { hit, needsReview, semanticReview, evidenceReview, sources, localOnly } = resolveAnswer(
      search,
      String(job.input.text),
    )
    if (needsReview || (!hit && localOnly))
      return {
        message: unconfirmedAnswer,
        knowledgeNeedsReview: true,
        ...(semanticReview && { semanticReview }),
        ...(evidenceReview && { evidenceReview }),
      }
    if (hit) {
      if (hit.retrieval) job.knowledgeRank = hit.retrieval
      return {
        message: hit.passage,
        source: { title: hit.title, scope: hit.scope },
        documentId: hit.id,
        ...(sources && { references: references(sources) }),
        ...(hit.semantic && { semantic: hit.semantic }),
        ...(hit.entityId && { documentEntityId: hit.entityId }),
        ...(hit.liveRevision && { documentRevision: hit.liveRevision }),
      }
    }
    // Very short questions may select a note even when document relevance
    // is insufficient. Check the answer itself before the task is persisted.
    const cached = read?.value.kind === 'note' ? read.value.note : undefined
    if (read && cached) read.used = true
    const note =
      cached ??
      agentAnswer(String(job.input.text), state.agents.find((a) => a.id === session.agentId)?.knowledge || '')
    const fee = note ? feeEvidence(String(job.input.text), state.rules) : undefined
    if (
      note &&
      ((fee ? !fee.matches('', note) : serviceFeeText(note)) ||
        (promptFilter && promptFilter().filterCopies(note) !== note))
    )
      return { message: unconfirmedAnswer, knowledgeNeedsReview: true }
    if (!note && external) {
      if (promptFilter && promptFilter().filterCopies(external.message) !== external.message)
        return { message: unconfirmedAnswer, knowledgeNeedsReview: true }
      return external
    }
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

// External retrieval is explicit and only allowed on a final, authorized
// knowledge task with no internal answer. No speculative text or simulation
// may leave the workspace through this path.
export function remoteRead(ctx: KnowledgeContext & { state: State }, session: Session, job: Job) {
  if (
    !ctx.externalAnswer ||
    job.capabilityId !== 'knowledge.query' ||
    job.input.intent !== 'knowledge.query' ||
    session.status !== 'active' ||
    session.simulation ||
    session.sandbox ||
    session.brief ||
    session.fork ||
    session.demo ||
    job.template ||
    job.dependsOn
  )
    return
  const intent = session.intents.findLast((i) => i.id === job.intentId)
  const agent = ctx.state.agents.find((a) => a.id === session.agentId)
  if (
    !intent ||
    intent.modelSelected ||
    !agent ||
    agent.flowId ||
    agent.topic?.enabled ||
    agent.assistance?.strictFacts
  )
    return
  const text = String(job.input.text)
  if (!text || text.length > 250 || agentAnswer(text, agent.knowledge)) return
  const { hit, needsReview, localOnly } = resolveAnswer(ctx.search, text)
  if (!hit && !needsReview && !localOnly) return ctx.externalAnswer
}
