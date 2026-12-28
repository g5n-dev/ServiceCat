import { isDeepStrictEqual } from 'node:util'
import { checkEvidence } from './knowledgeEvidence.ts'
import { references } from './customerContext.ts'
import type { Message, Session, Task } from '../shared.ts'
import { useOrderReceipt } from './orderReply.ts'
import { orderNotice } from './orderConnector.ts'
import { interpolate } from './tools.ts'
import {
  resolveAnswer,
  unconfirmedAnswer,
  type KnowledgePrompt,
  type KnowledgeSearch,
} from './knowledgeQuery.ts'

export type KnowledgeContext = {
  externalAnswer?: import('./knowledgeQuery.ts').ExternalAnswer
  search?: KnowledgeSearch
  promptFilter?: () => KnowledgePrompt
}

type Job = Task & { template?: string }

export function knowledgeSource(job: Job) {
  return job.capabilityId === 'knowledge.query' && job.status === 'completed'
    ? (job.result as { source?: import('../shared.ts').Message['source'] })?.source
    : undefined
}

function withhold(job: Job): Job {
  return { ...job, result: { message: unconfirmedAnswer, knowledgeNeedsReview: true } }
}

// A flow can wait after lookup, or publish a receipt after a sibling job.
// Check the selected version again without rewriting the execution record.
export function deliveryJob(job: Job, { search, promptFilter, externalAnswer }: KnowledgeContext): Job {
  if (job.status !== 'completed') return job
  if (job.capabilityId !== 'knowledge.query') {
    // A knowledge flow can finish with a connector. Check both the rendered
    // message and its fallback, leaving the recorded tool response intact.
    if (job.input.intent !== 'knowledge.query' || !promptFilter) return job
    const { filterCopies } = promptFilter()
    const plain = job.template ? { ...job, template: undefined } : job
    const fallback = toolAnswer(plain)
    const paused = filterCopies(fallback) !== fallback
    if (job.template) {
      const text = toolAnswer(job)
      const includesPausedResult = paused && text.includes(fallback)
      if (!includesPausedResult && filterCopies(text) === text) return job
    }
    return paused ? { ...plain, result: { message: unconfirmedAnswer } } : plain
  }
  const result = job.result as {
    message?: string
    documentEntityId?: string
    documentRevision?: string
    references?: ReturnType<typeof references>
    knowledgeNeedsReview?: boolean
    external?: { at?: number }
  }
  if (result?.knowledgeNeedsReview) return job
  if (result?.external && (!search || !externalAnswer?.isCurrent(result.external))) return withhold(job)
  if (!search) return result?.references ? withhold(job) : job
  const { hit, needsReview, localOnly, sources } = resolveAnswer(search, String(job.input.text))
  if (
    needsReview ||
    (!hit && localOnly) ||
    result?.documentEntityId !== hit?.entityId ||
    result?.documentRevision !== hit?.liveRevision ||
    (hit && result?.message !== hit.passage) ||
    ((sources || result?.references) &&
      !isDeepStrictEqual(result?.references, sources && references(sources)))
  )
    return withhold(job)
  // A valid document ID cannot vouch for invented text added by a
  // flow template. Preserve the verified source when dropping a bad wrapper.
  if (hit && job.template) {
    const rendered = toolAnswer(job)
    if (rendered !== hit.passage) {
      // Keep independently authored, non-conflicting single-answer copy.
      // Never let interpolation add claims or drop part of a multi-answer.
      const invalid =
        sources ||
        job.template.includes('{{') ||
        checkEvidence(rendered, [hit]).claims.some(
          (c) => c.status === 'conflict' || c.status === 'action' || c.status === 'sensitive',
        )
      if (invalid) return { ...job, template: undefined }
    }
  }
  // A fixed reply copied from a suspended article could otherwise be
  // attributed to a different, eligible article selected by the lookup.
  const note = !hit && typeof result?.message === 'string' && result.message
  const filter = (job.template || note) && promptFilter?.()
  if (
    filter &&
    ((note && filter.filterCopies(note) !== note) ||
      (job.template && filter.filterCopies(job.template) !== job.template))
  ) {
    if (hit) return { ...job, template: undefined }
    return withhold(job)
  }
  return job
}

export function toolAnswer(job: Job) {
  const notice = orderNotice(job)
  if (notice) return notice
  if (job.receipt) {
    if (job.receipt.review === 'rejected') return '端侧执行结果未获认可，请联系人工核实。'
    if (job.receipt.review === 'accepted') return '端侧执行结果已由人工核实。'
    return '已收到端侧执行回执，待人工核实，请勿重复提交。'
  }
  if (job.status === 'uncertain') return '外部操作的结果尚未确认，请联系人工核实，暂勿重复提交。'
  if (job.status === 'failed') return job.error || '操作未成功。'
  if (job.status === 'cancelled') {
    if (job.capabilityId === 'order.cancel' && !job.attempts && job.input.orderId)
      return '订单 ' + job.input.orderId + ' 的取消申请已撤销，未执行取消操作。'
    return '已撤销待执行任务。'
  }
  if (job.status === 'paused') return '任务已暂停。'
  if (job.status === 'waiting_approval') return '该操作需人工审批，尚未执行。'
  if (job.status !== 'completed') return '任务已加入执行队列。'
  const result = job.result as { message?: string; text?: string; knowledgeNeedsReview?: boolean }
  // This also applies to delayed approval receipts. A fixed flow template
  // must not reproduce a policy that the operator paused.
  if (job.capabilityId === 'knowledge.query' && result?.knowledgeNeedsReview) return unconfirmedAnswer
  const value =
    typeof result === 'string'
      ? result
      : Array.isArray(result)
        ? result.find((r) => r?.type === 'text')?.text
        : (result?.message ?? result?.text)
  // Preserve the full response in trace and task details. Only verified plain
  // text belongs in a customer message and in the speech synthesis queue.
  const text = typeof value === 'string' && value.trim() && !/^\s*[{[<]/.test(value) ? value : '操作已完成。'
  if (
    job.template &&
    !useOrderReceipt(job.orderOperation ?? job.capabilityId, job.input.intent, job.template)
  ) {
    try {
      return interpolate(job.template, { ...job.input, result: text })
    } catch {
      /* A missing reply variable should not turn a completed task into a failed action. */
    }
  }
  return text.slice(0, 3000)
}

// Bind a cited answer to its original execution, including after restart.
// A title can be reused, so an untraceable citation is unsafe to replay.
export function citedHistoryText(
  session: Session,
  message: Message,
  prompt: KnowledgePrompt,
  lastJob: (intentId: string) => Job | undefined,
  ctx: KnowledgeContext,
  external?: Job,
) {
  if (message.guided) return ''
  const { source, turnId } = message
  function current(job: Job) {
    const { search, externalAnswer } = ctx
    return search && deliveryJob(job, { search, externalAnswer, promptFilter: () => prompt }) === job
  }
  // External answers have no public source field. Preserve unrelated receipts
  // in a mixed turn when the external evidence expires or is superseded.
  const text =
    external && external.sessionId === session.id && !current(external)
      ? message.text.replaceAll(toolAnswer(external), '').trim()
      : message.text
  if (!source) return prompt.filterCopies(text)
  if (!turnId) return ''
  // A mixed turn may have more than one independently executed lookup.
  // Verify each receipt and remove only the invalid quote, leaving e.g.
  // a valid parcel status intact. Never mutate the customer's transcript.
  let traced = false,
    retained = text
  for (const intent of session.intents) {
    if (intent.messageId !== turnId) continue
    const job = lastJob(intent.id)
    const citation = job && knowledgeSource(job)
    if (!job || !citation || job.sessionId !== session.id) continue
    if (citation.scope === source.scope && citation.title === source.title) traced = true
    const { documentEntityId, documentRevision } = job.result as {
      documentEntityId?: string
      documentRevision?: string
    }
    if (
      documentEntityId &&
      documentRevision &&
      prompt.isCurrent(citation.scope, documentEntityId, documentRevision) &&
      current(job)
    )
      continue
    const quote = toolAnswer(job)
    if (!quote || !text.includes(quote)) return ''
    retained = retained.replaceAll(quote, '').trim()
  }
  return traced ? prompt.filterCopies(retained) : ''
}
