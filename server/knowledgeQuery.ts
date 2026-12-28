import type { KnowledgeScope, Match, PausedMatch } from '../knowledge.ts'

// Only the operator's explanation needs individual document metadata.
// Runtime fallback checks retain one bit, even for a very broad query.
export type LookupStatus = { found: boolean; feeConflict?: true }
export type PauseCheck = LookupStatus | Map<string, PausedMatch>
export type ResolvedKnowledge = {
  hit?: Match
  semanticReview: boolean
  needsReview: boolean
  evidenceReview?: boolean
  localOnly?: boolean
  sources?: Match[]
}
export type KnowledgeSearch = ((text: string, now?: number, paused?: PauseCheck) => Match[]) & {
  resolve?: (text: string, observe?: (hits: Match[], paused: boolean) => void) => ResolvedKnowledge
}
// Keep provider details and credentials outside the task scheduler.
export type ExternalResult = {
  message: string
  knowledgeNeedsReview?: boolean
  external: {
    candidates: number
    failed: number
    elapsedMs: number
    rerank: 'local' | 'remote' | 'fallback'
    provider?: string
    title?: string
    relevance?: number
    at?: number
  }
}
export type ExternalAnswer = {
  (text: string, signal: AbortSignal, current: () => boolean): Promise<ExternalResult | undefined>
  isCurrent: (evidence: { at?: number }) => boolean
}
export type KnowledgePrompt = {
  canStream?: boolean
  filterCopies: (text: string) => string
  isCurrent: (scope: KnowledgeScope, entityId: string, revision: string) => boolean
}
export const noKnowledgeMatch = '暂时没有找到匹配的资料。请补充具体问题，或转接人工客服。'
export const unconfirmedAnswer = '暂时无法确认这项信息，请联系人工客服核实。'

export function resolveAnswer(search: KnowledgeSearch | undefined, text: string): ResolvedKnowledge {
  if (search?.resolve) return search.resolve(text)
  const check: LookupStatus = { found: false }
  const hits = search?.(text, Date.now(), check) ?? []
  const semanticReview = requiresSemanticReview(hits)
  const hit = semanticReview ? undefined : hits[0]
  return {
    hit,
    semanticReview,
    needsReview: semanticReview || (!hit && (check.found || !!check.feeConflict)),
  }
}

// Search is diagnostic. Answering a customer is a separate, stricter decision.
// A lower configured recall threshold is useful for review but never permission
// to auto-answer. Equally worded copies of one answer are not alternatives.
export function requiresSemanticReview(hits: Match[]) {
  const first = hits[0]
  const path = first?.retrieval?.graph
  if (path && !first.retrieval?.lexical && !first.retrieval?.vector) {
    // General associations only aid discovery. Auto-answer only from a
    // unique explicit reference or synonym of the exact named concept.
    return (
      !!path.truncated ||
      !!path.ambiguous ||
      !path.anchor ||
      !!path.seed ||
      !path.relations.every((r) => r === 'references' || r === 'synonym') ||
      hits.some((h) => h.passage !== first.passage && h.retrieval?.graph?.anchor)
    )
  }
  if (!first?.semantic) return false
  const { cosine } = first.semantic
  return (
    first.retrieval?.vectorConflict === true ||
    cosine < 0.88 ||
    hits.some(
      (candidate) =>
        candidate.passage !== first.passage &&
        candidate.semantic !== undefined &&
        cosine - candidate.semantic.cosine < 0.03,
    )
  )
}

// Discard a rejected topic, keeping qualifications such as “没有发票能保修吗”.
export const rejectedTopic =
  /(?:不是|不想|不用|不要|不需要|不再|别)(?:再|在|给我|向我)?(?:问|咨询|了解|介绍|查询|说|讲)/
const topicBoundary = /[,，。;；!?！？]|而是|(?=我(?:只)?(?:想问|要问|想了解))/
export function knowledgeTopic(raw: string) {
  const text = raw.slice(0, 500).normalize('NFKC')
  if (!topicBoundary.test(text)) return rejectedTopic.test(text) ? '' : text.trim()
  return text
    .split(topicBoundary)
    .filter((clause) => !rejectedTopic.test(clause))
    .join(' ')
    .trim()
}

// Asking how to cancel a request leaves that request in force. Share
// this test with withdrawal targeting, which runs before classification.
export const withdrawalQuestion =
  /\b(?:how (?:can|could|do|would|to)|(?:can|could|may|should) i|what (?:is (?:required|needed|necessary)|do i (?:need|have to)|happens if)|would it be possible|is it possible)\b[^，。！？,;.!?]{0,80}\b(?:cancel|withdraw|retract|revoke|stop)\b/i

// An informational question can mention an order ID and a write operation.
// Never convert that combination alone into a proposal to change the order.
export function isPolicyQuestion(raw: string, text = knowledgeTopic(raw)) {
  if (withdrawalQuestion.test(raw) && /\b(?:refund|order|cancellation|request)\b/i.test(raw)) return true
  if (
    /\b(?:refund|cancellation|cancel order)\b/i.test(raw) &&
    (/\b(?:refund|cancellation)\s+is\s+(?:possible|available|allowed)|\b(?:whether|unsure|not sure|can you|could you)\s+(?:i\s+)?(?:get a )?(?:refund|cancel order)\b/i.test(
      raw,
    ) ||
      /可以|能否|政策|规则|手续费(?:是|吗|多少)/.test(raw)) &&
    !/\bplease\b|请帮我|帮我|only if|仅限|才(?:退款|取消)/i.test(raw)
  )
    return true
  // A question about eligibility, fees or procedure is not a request
  // to perform the operation. Keep "please refund ..." as an action.
  if (
    /\b(?:refunds?|cancellation|cancel|return)\b/i.test(raw) &&
    (/\b(?:can|may|could|should|would)\s+(?:i|we)\b|\b(?:how much|how long|how do|how can|how to|do i need|am i|is it possible|eligible|eligibility|qualify|entitled|would be possible|(?:a )?question about|want to ask|like to know|find out if|let me know whether|tell me whether|ask about|consequences of)\b/i.test(
      raw,
    ) ||
      /\b(?:refund|cancellation|return)\s+(?:polic(?:y|ies)|process|rules?|fees?|terms|eligibility|requirements?)\b|\bis (?:a |the )?refund (?:possible|available|allowed)\b/i.test(
        raw,
      ))
  )
    return true
  if (
    !text ||
    // A constraint on a requested action must reach the planner. Treating
    // it as an FAQ would lose the constraint on the next utterance.
    /按(?:照)?(?:刚才|原来?|之前|先前|上次)(?:说的|的)?(?:发货)?条件(?:申请|办理)?(?:退款|取消|改地址)|(?:免|无|不收|没有)手续费(?:时|后)?才(?:申请|办理)?(?:退款|取消|改地址)/.test(
      text,
    ) ||
    /(?:(?<!申)请|麻烦|帮我|给我|替我|现在|立即|直接|就)(?:你|先|马上|帮我|给我|把这[个笔]订单|按正常流程|申请|办理|提交)*(?:退款|退货|取消|改地址|修改地址|修改收货地址)/.test(
      text,
    )
  )
    return false
  return /(?:政策|规则|条件|流程|规定|步骤|教程|手续费|有效期|时限|费用标准|退款(?:会|是|能|可以)?原路(?:退回|返回|退还)(?:吗|么|嘛|呢)$|需要(?:什么|哪些|提供)|多久(?:能|可以|才会)?(?:到账|到帐|退回)|(?:怎么|怎样|如何)(?:才能|可以|办理|申请|操作|提交|发起|进行|自己)*(?:退货|退款|取消|修改|更换|改地址)|(?:退款|取消订单|退货)需要多久|(?:能否|可以|能不能|能)(?:申请|办理)?(?:退款|退货|取消订单|修改地址)[吗呢]?$)/.test(
    text,
  )
}

export function normalize(input: string) {
  return input
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')
}

// Strip conversational framing before comparing subjects. Keep the unabridged
// topic separately for exact matches against explicitly configured phrases.
export function terms(topic: string, keepCodes = false) {
  const input = keepCodes ? topic : topic.replace(/\b[a-z]{1,8}[-_]?\d{3,24}\b/gi, '')
  const raw = input
    .replace(
      /^(?:请问|你们的|你们|贵司的|贵司|你好|您好|麻烦|我想知道|我想了解|我想问|我要问|我想咨询|想了解|问一下|关于|请帮我查一下|想问|我问的是|是问|问的是|这个|一下|订单号|订单|[\s:：])+/g,
      '',
    )
    .replace(
      /(?:是多久|有多久|多久|多少天|多长时间|是多少|是什么时候|什么时候|是什么|是几点到几点|是几点|怎么样|怎么办|是怎样的|有哪些|怎么查|可以吗|吗|呢|啊|呀|吧|[?？!！\s])+$/g,
      '',
    )
    .replace(/的/g, '')
  return normalize(raw) || normalize(topic)
}

// Keep qualifiers intact when using the built-in aliases. Never drop a
// customer tier, a specific store, or a product when looking up an alias.
export function knowledgeAlias(subject: string) {
  if (subject.includes('营业时间')) return subject.replace('营业时间', '工作时间')
  if (/^(?:多少金额可以|满多少|多少)?包邮$/.test(subject)) return '免运费'
}

// An ordinary keyword search for a branch or a product must not pick
// a service charge without checking its business and scope. Shipping and
// product-price FAQs still use ordinary retrieval.
export function serviceFeeText(text: string) {
  return (
    /手续费|服务费|取消费|退款费|改址费|\b(?:refunds?|returns?|cancellation|processing|service) fees?\b/i.test(
      text,
    ) ||
    (/退款|退货|取消订单|撤单|改址|修改地址|\b(?:refunds?|returns?|cancel|address)\b/i.test(text) &&
      /收费|费用|扣费|免费|扣款|\b(?:fees?|costs?|charges?)\b/i.test(text))
  )
}

export function agentAnswer(query: string, notes: string) {
  const topic = terms(knowledgeTopic(query), /营业时间|包邮/.test(query))
  const subject = knowledgeAlias(topic) ?? topic
  if (subject.length < 2) return
  const sentences = notes.match(/[^。！？；\n]+[。！？；]?/g) || []
  return sentences.find((line) => normalize(line).includes(subject))?.trim()
}
