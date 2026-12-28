import { normalizedScope } from './feeLimits.ts'
import { parseNumber } from '../knowledgeNumber.ts'

// A title, a question and a passage may word the same charge differently.
// Remove only known framing, service names and rate expressions. Keep the
// remaining product, branch, channel and region names literally, including
// model numbers. A shorter product name cannot authorize a longer one.
const service =
  /(?:修改|变更|更改|换|改)(?:收货)?地址|(?:收货)?地址(?:修改|变更|更改|改)|收货地址|改址|退货退款|仅退款|退款|退货|取消订单|撤单|退单|\b(?:refunds?|refunding|returns?|cancel(?:lation)?(?: order)?|(?:change (?:my )?)?(?:shipping )?address)\b/g
export const audienceTerms =
  /(?:非|不(?:是|属于)|没有|非注册|普通|白金卡?|铂金卡?|金卡?|银卡?|钻石|高级|超级|svip|vip)?会员|\b(?:(?:non[ -]?|gold |silver |platinum )?members?|s?vip)\b/g
const charge =
  /(?:取消|退款|改址|额外|服务|手续|处理|操作)费|费用|收费|扣费|扣钱|收钱|要钱|花钱|付费|价格|报价|\b(?:fees?|costs?|charg(?:ed|es?)|price)\b/g
const waived =
  /(?:免(?:收取?|除)?|无需(?:支付|收取?)?|不(?:收取?|需要(?:支付)?|扣除?)|没有|无|零)(?:(?:任何|额外|订单|退款)?(?:手续|服务|改址|取消|退款)?费(?:用)?|钱)|免费|不收费|\b(?:free of charge|free|no (?:fee|charge)s?)\b/g
const amount =
  /(?<![a-z0-9_.+-])(?:[¥$]\s*)?(?:\d{1,9}(?:\.\d{1,2})?|[零〇一二两三四五六七八九十百]{1,6})\s*(?:美元|美金|元|块钱?|%|人民币|rmb\b|cny\b|usd\b)|[¥$]\s*\d{1,9}(?:\.\d{1,2})?(?!\d|\.\d)/g
const exclusion =
  /除外|不适用|不包含?|不包括|不在范围|另计|另议|起步|最低|最高|封顶|阶梯|另加|满.{0,8}(?:减|免)|\b(?:except|excluding|minimum|maximum|starting at)\b/
const conversational =
  /麻烦(?:帮我)?|请(?:帮我|问|查一下)|我想(?:咨询|知道|了解|问一下)|问一下|只问|我想|我的|我在|你们的?|帮我|告诉我|想问|先查|查一下|咨询|关于|看看|核实|呀|确认一下|申请|办理|收取|标准|需要不需要|需不需要|要不要|收不收|会不会|有没有|是不是|是否|怎么(?:算|收|扣)|如何(?:算|收|扣)|怎么算|多少(?:钱|元)?|几块钱|需要|有无|要收取?|订单(?:编号|号)?(?:是|为)?|单号(?:是|为)?|有没有|多少钱|\b(?:please|how much|what(?:'s| is)|is|are|any|do|i|my|order|the|a|an|there|for|at|in|on|to|it|will|be|does|apply|pay)\b/g
const description =
  /仅适用(?:于)?|适用于|仅限|限于|只限|仅适用|每笔|每次|每单|按笔|按次|按单|按订单|按每(?:笔|单|次)|需(?:要)?支付|需(?:要)?收取|需付|收取|计收|计费|收取标准|扣取|扣除|应付|共计|人民币|金额为|标准|政策|规则|条款|说明|通用|\b(?:per (?:order|transaction)|policy|is|are|the|for|at|in|on|only)\b/g

export const canonicalFeeText = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '')

function qualifiers(text: string, question: boolean) {
  return text
    .replace(service, ' ')
    .replace(audienceTerms, ' ')
    .replace(/(?:怎么|如何|收不|要不要|是否|会不会|需不需要)收费|收费标准|收取手续费|(?:怎么|如何)计算/g, ' ')
    .replace(charge, ' ')
    .replace(question ? conversational : description, ' ')
    .replace(/(?:我是|我属于|仅限|限于|适用(?:于)?)/g, ' ')
    .replace(/(?:购买|买到|买)(?:的)?/g, ' ')
    .replace(/(?<![a-z0-9])\.|\.(?![a-z0-9])|[\s，,。!?、;:()【】“”]/g, '')
    .replace(
      /^(?:请|我|在|到|仅|按|收|需|要|会|有|是|为|的)+|(?:吗|呢|啊|么|吧|的|按|收|需|要|会|有|是|为|应|了)+$/g,
      '',
    )
}

// An explicit monetary amount in a question might be a threshold, a
// subtotal or a counter-offer. Do not silently drop it to find a price.
export function questionScope(text: string) {
  const question = text.replace(/(?<![a-z0-9])sc\d{8}(?![a-z0-9])/g, ' ')
  if (
    exclusion.test(question) ||
    /非(?!会员)|除了|不是(?!会员)|(?:或者|以及|或|与|(?:店|会员|地区)和).{1,12}(?:店|会员|地区)/.test(
      question,
    )
  )
    return null
  return normalizedScope(qualifiers(question.replace(/^我是说/, ''), true))
}

function rate(raw: string) {
  const number = raw.match(/\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百]+/)?.[0]
  const value = number && parseNumber(number)
  if (typeof value !== 'number') return
  const currency = raw.includes('%') ? '%' : /\$|usd|美元|美金/.test(raw) ? 'usd' : 'cny'
  return currency + Math.round(value * 100)
}

// Compare all relevant, live quotes before ranking or limiting results.
// Reject tiered passages as a unit. Never send a sentence pasted together
// from different versions or infer a rate from the document keywords.
export function feeClause(title: string, passage: string) {
  if (exclusion.test(title) || exclusion.test(passage)) return
  const values: string[] = []
  const body = passage
    .replace(waived, () => {
      values.push('cny0')
      return ' '
    })
    .replace(amount, (raw) => {
      values.push(rate(raw) ?? '')
      return ' '
    })
  if (values.length !== 1 || !values[0]) return
  const header = normalizedScope(qualifiers(title, false))
  const detail = normalizedScope(qualifiers(body, false))
  if (header && detail && header !== detail) return
  return { scope: header || detail, rate: values[0] }
}
