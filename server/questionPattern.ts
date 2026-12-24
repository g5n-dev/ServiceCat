import { actionPrefix } from '../intentTerms.ts'
import { defaultInterruption, speechKey } from '../speech.ts'

const shortReplies = new Set(defaultInterruption.backchannels.map(speechKey))
const chatter =
  /^(?:嗯+|哦+|啊+|哈+|好的?[吧啊]?|知道了|明白了?|谢谢你?|多谢|没事了?|在吗|再见|收到|ok(?:ay)?|no|bye|thanks?|thankyou)$/
// Free-form identity, address and credential fields cannot be safely
// extracted by stripping digits. Exclude the whole label when in doubt.
const identity =
  /我叫|本人叫|我是[\p{Script=Han}]{2,4}(?:[,。\s]|$)|(?:姓名|联系人|微信)\s+\S|my name is|i am [a-z]+ [a-z]+/u
const address =
  /住址|住在|省.{1,12}市|(?:路|街|巷)\s*[甲乙丙\d零〇一二三四五六七八九十百]{1,10}号|街道|门牌|邮编|address\s*(?:[:=]|is\b|to\b)|\b(?:street|avenue|road)\b/
const field =
  /(?:收件人|收货人|地址|姓名|联系人|名字|微信|密码|口令|验证码|密钥)\s*(?:[:=是叫为]|改成|改为|换成)/
const secret =
  /(?:密码|口令|密钥)\s+\S|\b(?:bearer|api[-_ ]?key)\b|\b(?:token|password|secret)(?:\s*[:=]|\s+[\w.-]{5,})|\bsk-\w/
const referenceOnly =
  /^(?:我的)?(?:订单(?:号码?)?|运单号|单号|快递单号|电话|手机号(?:码)?|邮箱|order(?: id| number)?|phone|email|id)$/
const greetings =
  /^(?:(?:你们?好|您好|请问一下|请问|请(?=帮|麻烦|勿|不要|给|问|告诉)|麻烦(?:你们?|您)?|帮我|帮忙|我想知道)|(?:hello|hi|hey|please|kindly|could you|can you)\b)\s*/

// A displayable lexical key, not a quotation or an inferred intent.
// Keep the full action, its negation and any other clauses in their original order.
export function questionPattern(text: string): string | undefined {
  // Never group by a truncated prefix. The last clause may reverse the first.
  if (!text || text.length > 512) return
  let s = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
  if (identity.test(s) || address.test(s) || field.test(s) || secret.test(s)) return
  s = s.replace(/(?:https?:\/\/|www\.)[^\s,。！？]+/gu, ' ')
  if (s.includes('@')) {
    s = s.replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+/gu, ' ')
    if (s.includes('@')) return
  }
  s = s
    .replace(/(?:手机号码?|电话|邮箱|\bphone|\be-?mail)\s*[:=]?\s*(?=[+\d(])/gu, ' ')
    .replace(
      /(?:订单号(?:码)?\s*[:#=]?|\border (?:number|id)\s*[:#=])\s*[a-z_-]{6,}(?=$|\s*[,。!?])/g,
      (value) => (value.startsWith('订单') ? '订单' : 'order'),
    )
    .replace(/订单号(?:码)?\s*[:#=]?\s*(?=[a-z_-]*\d)/g, '订单')
    .replace(/\border\s+(?:id|number)\s*[:#=]?\s*(?=[a-z_-]*\d)/g, 'order ')
    .replace(/\bsc\s+(?=\d)/g, ' ')
    .replace(/(?:[零〇幺一二两三四五六七八九十][ ,、-]*){3,}/gu, ' ')
    .replace(/[a-z\p{N}][a-z\p{N}_.+-]*/gu, (word: string, offset: number, source: string) => {
      // Short time periods change the meaning of warranty and return questions.
      if (
        /^\d{1,2}$/.test(word) &&
        /^\s*(?:天|个?月|年|周|小时|分钟|days?\b|weeks?\b)/.test(source.slice(offset + word.length))
      )
        return word
      return /[a-z_-]{16}|[\p{N}_]|[a-z]\.[a-z]/u.test(word) ? ' ' : word
    })
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, '')
    .trim()
  while (greetings.test(s)) s = s.replace(greetings, '')
  s = s.replace(/(?:谢谢您?|多谢|\bthanks?|\bthank you)$/, '').trim()
  if (s.startsWith('请') && actionPrefix.test(s.slice(1))) s = s.slice(1)
  s = s.replace(/^(?:查询|查看|查)(?:一下|下)?(?=我的订单|订单|物流|快递|运单)/, '查询')
  // Restrict inversion to complete, unqualified questions. Extra terms can
  // change the subject (invoice headers), time window, or polarity.
  const invoice =
    /^(?:发票(?:怎么|怎样|如何)(开具?|下载|申请)|(?:怎么|怎样|如何)(开具?|下载|申请)发票|(?:怎么|怎样|如何)开票)$/.exec(
      s,
    )
  if (invoice) {
    const verb = invoice[1] || invoice[2] || '开'
    return verb.startsWith('开') ? '如何开发票' : '如何' + verb + '发票'
  }
  if (s.length < 2 || s.length > 72 || referenceOnly.test(s)) return
  const key = speechKey(s)
  if (chatter.test(key) || shortReplies.has(key)) return
  return s
}
