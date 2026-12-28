import { limits, uncertainPlace } from './feeLimits.ts'
import { endsFeeTopic } from '../turnHistory.ts'
import type { FeeContext } from '../routing.ts'
import type { Intent, IntentRule, Session } from '../shared.ts'
import { feeCriteria } from './feeEvidence.ts'
import { canonicalFeeText } from './feeScope.ts'
import { isPolicyQuestion } from './knowledgeQuery.ts'
import { consultationKind } from './orderConsultation.ts'
import { previousInput } from './turnResume.ts'

// Keep only known dimensions. An unrecognized qualifier must not silently
// disappear when the next utterance replaces one of the other dimensions.
export function feeContext(text: string, rules: IntentRule[]): FeeContext | undefined {
  const basis = feeCriteria(text, rules)
  if (!basis) return
  const { service, requested, audience } = basis
  const parts = limits(requested)
  if (!parts || parts.audience) return
  if (audience)
    parts.audience = audience === 'member' ? '会员' : audience === 'non-member' ? '非会员' : audience + '会员'
  return { service, ...parts }
}

export function parseFeeChange(text: string) {
  if (text.length > 80 || /那[个家]|另外|其他|其它|同一个/.test(text)) return
  const normalized = canonicalFeeText(text).replace(/[?!.。 ]+$/, '')
  const forward = /^不是([^,]+),\s*(?:而)?是([^,]+)$/.exec(normalized)
  const reverse = /^是([^,]+),\s*不是([^,]+)$/.exec(normalized)
  if (forward || reverse) {
    const old = forward ? forward[1] : reverse![2]
    const value = forward ? forward[2] : reverse![1]
    return { old, value, replacement: limits(value) }
  }
  const label = normalized
    .replace(/^那(?:么)?/, '')
    .replace(
      /^(?:请问|只问|如果是|我是说|我说的是|我说|我问的是|我?是在|我是|应该是|更正(?:一下)?[,]?\s*是?|换成|what about |how about )/,
      '',
    )
    .replace(/(?:买的|的?呢|的|吗)$/, '')
    .replace(/(?:的)?(?:手续费|费用|收费)(?:多少|怎么收|是多少)?$/, '')
    .replace(/[,，]\s*/g, '')
  if (!label) return
  return limits(label)
}

// Resolve an explicit correction against this request only. The extracted
// words can be shared, but a mismatched prior field cannot be corrected.
export function feeChange(text: string, context: FeeContext, parse = parseFeeChange) {
  const update = parse(text)
  if (!update || !('old' in update)) return update
  const { old, value, replacement } = update
  if (context.product && (old === context.product || old === '这个商品') && replacement?.product === value)
    return replacement
  if (context.place && (old === context.place || old === '这个门店') && replacement?.place === value)
    return replacement
}

// Short questions and unnumbered denials must agree about which price
// question is still active, including after a skipped voice backchannel.
export function activeFeeSource(session: Session, prior: Intent, text: string) {
  if (
    !prior.feeContext ||
    (prior.status !== 'completed' && prior.status !== 'waiting_approval') ||
    prior.topicClosed ||
    prior.contextClosed ||
    prior.type !== 'knowledge.query' ||
    prior.capabilityId !== 'knowledge.query' ||
    !prior.messageId ||
    session.awaitingAiTurn
  )
    return
  const last = session.messages.at(-1)
  const current = last?.role === 'user' && last.text === text && prior.messageId !== last.id
  if (current && (last.caseInfo?.aiResumed || last.attachments?.length)) return
  const previous = previousInput(session, session.messages.length - Number(current))
  if (
    !previous ||
    previous.id !== prior.messageId ||
    previous.attachments?.length ||
    previous.caseInfo?.continuedFrom ||
    session.intents.some((i) => i !== prior && i.messageId === prior.messageId)
  )
    return
  for (
    let i = session.messages.length - Number(current) - 1;
    i >= 0 && session.messages[i] !== previous;
    i--
  ) {
    if (endsFeeTopic(session.messages[i])) return
  }
  return previous
}

export function feeFollowUp(
  session: Session,
  prior: Intent,
  text: string,
  rules: IntentRule[],
  read: typeof feeContext & { change?: typeof parseFeeChange } = feeContext,
) {
  const context = prior.feeContext
  if (!context || text.length > 80) return
  const patch = feeChange(text, context, read.change)
  if (
    !patch ||
    (patch.place && context.place && patch.place !== context.place && uncertainPlace(context.place))
  )
    return
  const previous = activeFeeSource(session, prior, text)
  if (!previous) return
  // A patch contains only the named, nonempty price dimensions.
  // Build a query without materialising a merged record and an array
  // for every intermediate historical turn.
  const { service } = context
  const {
    place = context.place,
    channel = context.channel,
    product = context.product,
    audience = context.audience,
  } = patch
  const query = (place ?? '') + (channel ?? '') + (product ?? '') + (audience ?? '') + service + '手续费'
  // Alias/rule edits can invalidate the subject during a conversation.
  // The same canonical question must still resolve to the same dimensions.
  const checked = read(query, rules)
  if (
    !checked ||
    checked.service !== service ||
    checked.audience !== audience ||
    checked.place !== place ||
    checked.channel !== channel ||
    checked.product !== product
  )
    return
  return { context: checked, text, link: { messageId: previous.id, query } }
}

export { feeClarificationCue } from './orderConsent.ts'

// A Han correction either starts with an explicit correction marker or
// qualifies another word with 的. Spacing and non-Han input, including
// compatibility ideographs, always need normalization before matching.
const possibleCorrection = /^[我不非没说是指换]|的.|[^\u3400-\u9fff？！。?!.]/

// Correcting a price qualifier is not a cancellation of an order.
export function feeClarification(text: string, afterFee: boolean) {
  if (!afterFee) return
  if (!possibleCorrection.test(text)) return
  const t = canonicalFeeText(text).replace(/[?!.。 ]+$/, '')
  if (
    /^(?:我)?(?:不是|不属于|没开通|非)(?:[a-z\u3400-\u9fff]{0,8}会员|s?vip)(?:的?呢|吗)?$/.test(t) &&
    !/^非会员/.test(t)
  )
    return '请说明要查询的会员类别和收费项目。已有申请保持不变。'
  if (/^(?:我)?(?:说的是|指的是|是说|换成)(?:另外|其他|其它|那家|这家|哪家)/.test(t))
    return '请说明要核对的具体门店或商品。已有申请保持不变。'
  if (
    /^(?:是[^,]+,)?不是[^,]+,?\s*(?:而)?是[^,]+$|^是[^,]+,\s*不是[^,]+$/.test(t) &&
    /店|地区|型号/.test(t) &&
    !/退款|退货|取消订单|改址|撤回|停止/.test(t)
  )
    return '请说明要核对的具体门店或商品。已有申请保持不变。'
  if (/^(?:我)?(?:不是|不在|非)(?:.{0,14}(?:店|地区|商品|产品|型号|款式)|这[单里])(?:的?呢|的|吗)?$/.test(t))
    return '请说明要核对的门店或商品。已有申请保持不变。'
  if (!/退款|退货|取消订单|撤单|修改(?:收货)?地址|改址|返款|\b(?:refunds?|returns?|cancel|address)\b/.test(t))
    return
  // Only a correction can require another policy and fee classification.
  if (
    /^(?:(?:我)?(?:指的是|是说|说的是)|i mean\b)/.test(t) ||
    /^不是(?:退货|退款)[, ]+(?:是)?(?:退款|退货)$/.test(t) ||
    /^(?:那)?[\p{Script=Han}a-z0-9]{1,12}(?:门店|地区|会员)的(?:退款|退货|取消订单|改址)(?:呢)?$/u.test(t)
  ) {
    if (
      /转人工|撤回|停止|不要|不用|不办|先别|取消申请|进度|结果|状态|到账|物流|是否已经|政策|流程/.test(t) ||
      isPolicyQuestion(text) ||
      consultationKind(text)
    )
      return
    return '请说明要咨询的收费项目和适用条件。如需办理，请明确提出操作并提供完整订单号。'
  }
}
