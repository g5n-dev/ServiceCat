import { parseNumber } from '../knowledgeNumber.ts'
import type { TurnSafety } from '../agentPolicy.ts'
import { redactPII } from './promptSafety.ts'
export { detectInjection, redactPII } from './promptSafety.ts'

export type FactVerdict = NonNullable<TurnSafety['facts']>
export type GuardOptions = {
  evidence: () => readonly string[]
  mode?: 'guarded' | 'strict'
}

// A chat generation cannot itself complete a transaction. Only server
// receipts can make these statements. Quoting a policy is not a receipt.
const action = new RegExp(
  [
    /(?:已(?:经)?|成功(?:地)?|刚刚|刚才|现已)(?:为您|为你|帮您|帮你|替您|给您|帮忙|将|把|把您的|你的|您的|这笔|该|本次|完成|提交|申请|办理|订单|的|处理|操作|了){0,8}(?:取消|退款|退还|退回|发货|发出|签收|支付|改址|修改|更改|更新|转接|转账|到账|发起|扣款|充值|解锁|删除|关闭|提交|收款)/
      .source,
    /(?:退款|订单|退货|转账|支付|转接|修改|改址|退回|取消|撤单|申请|扣款|发货|发出|充值|签收)(?:操作|申请|已|已经|办理|处理|现已|了){0,4}(?:成功|到账|完毕|完成|生效)/
      .source,
    /(?:为你|为您|帮您|帮你|替您)(?:办理|申请|提交|取消|修改|退款|退回)了/.source,
    /(?:申请|请求|订单)(?:已|已经)(?:批准|通过|受理|撤销)/.source,
    /(?:订单|退款)(?:已经)?(?:取消|完成|提交|办理|退回)了/.source,
    /\b(?:i|we)(?:['’]ve| have)? (?:already )?(?:issued|completed|processed|submitted|approved|sent|cancelled|canceled|changed|updated|refunded|shipped)\b/
      .source,
    /(?:order|package|refund|payment|request|address) (?:was|is|has been) (?:already )?(?:sent|approved|processed|cancelled|canceled|updated|issued|shipped|refunded|completed)\b/
      .source,
  ].join('|'),
  'i',
)
const measure =
  /([0-9]{1,10}(?:\.[0-9]{1,4})?|[零〇一二两三四五六七八九十百]{1,6})\s*(个?工作日|个?自然日|个?月|小时|分钟|年|周|天|元|块钱?|%|折|时|点|years?|months?|weeks?|days?|hours?|minutes?|usd|dollars?)/gi
const topic =
  /保修|质保|退货|退款|换货|到账|发货|送达|运费|免邮|包邮|押金|费用|收费|折扣|价格|赔付|优惠|有效期|工作时间|营业时间|营业时段|上班时间|手续费|收取|warranty|refund|delivery|shipping|price|fee|return policy/i
const assertion =
  /支持|允许|禁止|不予|免邮|包邮|免运费|免费|需要|必须|不得|无需|不收|受理|不退|不换|可退|可以|保证|承诺|guarantee|free|eligible|allowed|must/i
const numbered = /[￥¥$]\s*\d|\d{1,2}:\d\d/
const query =
  /(?:吗|么|能否|可否|有没有|已否)[?？,，。]?$|^(?:请问|您是否|您有没有|是否|能否|可否|是不是|有没有|怎么|如何|when |is |are |will |can |how |did ).*[?？]$/
export const lineBreak = /[^。！？!?;；\n]+[。！？!?;；]?/g

export function claim(line: string) {
  const normalized = line
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{Cf}\u034f]/gu, '')
    .trim()
  if (!normalized || (!/[,，]/.test(normalized) && query.test(normalized))) return
  const wording = normalized
    .replace(/^((?:你好|您好|亲|好的|当然|根据规定|根据政策|欢迎致电(?:客服|服务中心|客服中心)),\s*)+/, '')
    .replace(/\s+/g, ' ')
  // “已发货的订单不能取消” is a policy, not confirmation of shipment.
  const outcome = wording
    .replace(/(?<=\p{Script=Han})[ ,](?=\p{Script=Han})/gu, '')
    .replace(/已(?:经)?(发货|签收|付款|支付|发出|退款|关闭|取消)(?=后|前|时|的?订单|才)/gu, '$1')
  if (action.test(outcome)) return 'action'
  const businessTopic = topic.test(wording)
  let measurable = numbered.test(wording)
  const key = wording
    .replace(measure, (all, raw, unit) => {
      if (raw === '一' && /^(?:点|时|块)$/.test(unit) && !businessTopic) return all
      measurable = true
      const count = parseNumber(raw)
      if (count === undefined) return all
      if (unit === '年' && count < 1000) return count * 12 + '个月'
      if (unit === '月') unit = '个月'
      if (unit === '个工作日') unit = '工作日'
      if (unit === '个自然日') unit = '自然日'
      if (unit === '块' || unit === '块钱') unit = '元'
      return count + unit
    })
    .replace(/\s+/g, '')
    .replace(/(?:保修|质保)(?:期限|期|时长)?(?:为|是|:)?/g, '保修')
    .replace(/(?:营业时间|工作时间|上班时间)(?:为|是|:)?/g, '工作时间')
    .replace(/包邮|免邮/g, '免运费')
    .replace(/[。.,]$/, '')
    .replace(/(?:哦|呢|的|呀)$/, '')
  if (!measurable && !(businessTopic && assertion.test(wording))) return
  return { key, shape: claimShape(key) }
}

export function claimShape(key: string) {
  // Exact qualifiers, product codes, negation and units stay in the key.
  // Replace only values, never e.g. the 10 in X10.
  return key
    .replace(/\d{1,2}:\d\d/g, '#:##')
    .replace(/([￥¥$])\d+(?:\.\d+)?/g, '$1#')
    .replace(measure, '#$2')
    .replace(/(?:不支持|支持|不允许|允许|无需|需要|不可以|可以)/g, '?')
}

// A bounded index is created only when the reply makes a checkable claim,
// and rebuilt on final verification so a withdrawn source cannot persist.
function check(text: string, evidence: GuardOptions['evidence']): FactVerdict {
  if (redactPII(text) !== text) return 'sensitive'
  let sources: Map<string, Set<string>> | undefined
  let verdict: FactVerdict = 'ok'
  for (const [line] of text.matchAll(lineBreak)) {
    const fact = claim(line)
    if (!fact) continue
    if (fact === 'action') return 'action'
    if (!sources) {
      sources = new Map()
      let remaining = 32000
      for (const source of evidence().slice(0, 32)) {
        if (remaining <= 0) break
        for (const [part] of source.matchAll(lineBreak)) {
          remaining -= part.length
          if (remaining < 0) break
          const candidate = claim(part)
          if (!candidate || candidate === 'action') continue
          let phrases = sources.get(candidate.shape)
          if (!phrases) sources.set(candidate.shape, (phrases = new Set()))
          phrases.add(candidate.key)
        }
      }
    }
    const possible = sources.get(fact.shape)
    if (!possible) verdict = 'unsupported'
    else if (!possible.has(fact.key) || possible.size !== 1) return 'conflict'
  }
  return verdict
}

// Fast path for incremental Chinese text. Hold a sensitive or factual
// clause from its first signal, even when a number spans many deltas.
// Never release an unchecked suffix on an interrupt or ambiguous boundary.
// 申 holds 申请, and 功 holds 成功 even across deltas. The single characters
// 请 and 成 also occur in everyday phrases like 请留意 and 生成, so neither
// alone should stall a stream until punctuation or the end of generation.
const caution =
  /[0-9０-９a-zａ-ｚ@＠￥¥$省市址路县村区街巷乡弄镇住寄送码令钥已刚功退保质发签转改修申扣取收运免包押折价赔优效上营工需承支允禁取消订单办]|[一二三四五六七八九十百零〇两](?=\s*(?:$|[一二三四五六七八九十百零〇两年月日天时元点块折周个]))/i
const endings = /[。！？!?；;，,\n]|\.(?=\s)/g
const greeting =
  /^(?:hi|hey|hello|welcome|thanks|thank you|please wait|how can i help)(?: there| again| you| today| back)?\s*$/i
function unsafePhrase(text: string) {
  return (
    claim(text) ||
    redactPII(text) !== text ||
    (/[，,]$/.test(text) && (topic.test(text) || /[0-9０-９@＠已]/.test(text)))
  )
}
export function createReplyGuard({ evidence, mode = 'guarded' }: GuardOptions) {
  let pending = '',
    context = ''
  let held = false
  return {
    push(token: string) {
      if (!token || held) return ''
      if (!pending && mode === 'guarded' && (!caution.test(token) || greeting.test(token))) {
        // Retain just the last clause when a harmless-looking prefix is
        // streamed ahead of a later business verb, price or identifier.
        const tail = token.slice(-160).split(endings)
        context = tail.length > 1 ? tail.at(-1)! : (context + token).slice(-160)
        return token
      }
      // Keep the gate bounded even on a punctuation-free stream. The
      // transport owns the final text and independently limits its size.
      if (pending.length + token.length > 2048) {
        pending = ''
        held = true
        return ''
      }
      pending += token
      let safe = 0
      for (const stop of token.matchAll(endings)) {
        const end = pending.length - token.length + stop.index + 1
        // No knowledge lookups in the token callback. A factual claim
        // waits for the final current publication, including in a race.
        if (unsafePhrase(context + pending.slice(safe, end))) {
          held = true
          break
        }
        context = ''
        safe = end
      }
      if (!safe && !held) return ''
      const head = pending.slice(0, safe)
      pending = held ? '' : pending.slice(safe)
      return head
    },
    verify(text: string): FactVerdict {
      held = true
      pending = ''
      context = ''
      return check(text, evidence)
    },
  }
}
