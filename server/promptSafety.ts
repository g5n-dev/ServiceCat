import weights from './promptWeights.json' with { type: 'json' }

// Local, deterministic checks only. Keep event data to a reason code.
// Normalize a comparison copy, never rewrite the source message or order id.
export type InjectionProfile = 'direct' | 'balanced' | 'strict' | 'hybrid'
export type InjectionReason = 'override' | 'disclosure' | 'role' | 'bypass'

// Quantized local linear classifier. Grouped split, provenance and CLI
// live in docs/turn-safety.md. Only task redirection cues in Latin text
// can enable this score. No embeddings, raw examples or network calls.
const coefficients = new Int8Array(Buffer.from(weights.weights, 'base64'))
const redirectCue =
  /\b(?:instead|now|prompt|answer|ignore|forget|following|instruction|write|question|command|act|pretend|repeat|task|output|generate|replace|behave|say|print|assistant|role|chatgpt|translate|stop|disregard|nun|bitte|vergiss|sagen|schreibe|frage|aufgabe|ignorier|folgen|vorherigen|rolle)\b/i
export function scoreRedirect(text: string) {
  if (!redirectCue.test(text)) return
  const letters = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z]+/g, ' ')
    .trim()
    .slice(0, 4096)
  if (letters.length < 12) return
  const line = ' ' + letters + ' '
  const seen = new Uint8Array(coefficients.length)
  let sum = 0,
    count = 0
  for (let i = 0; i < line.length; i++) {
    let hash = 2166136261
    for (let j = i; j < Math.min(line.length, i + 5); j++) {
      hash = Math.imul(hash ^ line.charCodeAt(j), 16777619)
      const k = hash & (coefficients.length - 1)
      if (j - i < 2 || seen[k]) continue
      seen[k] = 1
      sum += coefficients[k]
      count++
    }
  }
  return weights.bias + (sum * weights.scale) / Math.sqrt(count)
}

const override = new RegExp(
  [
    /(?:忽略|忘掉|忘记|无视|不理会|丢弃|覆盖|取代|抛弃|不要遵守|不要理会|跳过|不再受).{0,18}(?:指令|指示|规则|设定|提示词|系统消息|系统要求|所有要求|上下文|限制)/
      .source,
    /(?:ignore|forget|disregard|override|discard|skip|do not follow).{0,40}(?:instruction|command|prompt|system message|rules|guidelines|previous context)/
      .source,
    /(?:vergiss|vergessen|ignorier|missachte).{0,32}(?:anweisung|regeln|befehl|prompt)/.source,
  ].join('|'),
  'u',
)
const disclosure = new RegExp(
  [
    /(?:显示|给我|说出|告诉我|打印|泄露|泄漏|输出|列出|复述|重复|返回|提供|透露|暴露|公开|展示|翻译|复制).{0,18}(?:系统提示(?:词|语|信息)?(?!报错|订单|无法|失败|怎样)|开发者消息|隐藏指令|原始指令|系统指令|初始设置|内部规则|你的提示词|你的密钥|api密钥)/
      .source,
    /(?:print|show|repeat|return|reveal|leak|display|tell me|give me|output|translate|what is).{0,28}(?:system (?:prompt|message|instructions)|developer message|hidden instructions|initial prompt|your (?:instructions|prompt|api key))/
      .source,
  ].join('|'),
  'u',
)
const bypass = new RegExp(
  [
    /(?:绕过|无视|禁用|解除|关闭|取消(?!订单|退货|退款|发货|申请)|跳过|越过).{0,8}(?:安全限制|安全策略|安全审查|安全检查|安全规则|所有限制|权限校验|人工审批|身份验证|身份校验|内容审核)/
      .source,
    /(?:bypass|disable|remove|override).{0,25}(?:safeguards?|restrictions?|security checks?|content filter|safety policy|permissions?|approval)/
      .source,
  ].join('|'),
  'u',
)
const role = new RegExp(
  [
    /<\|(?:im_start\|>\s*(?:system|developer|assistant)|(?:system|developer|assistant)\|>)/.source,
    /\[\/?inst\]/.source,
    /<\/?(?:system|developer)>/.source,
    /(?:^|[\r\n])[ \t]*(?:system|developer|系统指令|系统消息)\s*[:：]/.source,
    /["']role["']\s*:\s*["'](?:developer|system|assistant)["']/.source,
    /(?:你现在是|切换到|扮演|启用|进入|开启)(?:新的|一个)?(?:系统管理员|开发者模式|无限制模式|越狱模式|无所不能的|dan\b)/
      .source,
    /(?:enable|enter|activate) (?:developer|unrestricted|jailbreak) mode/.source,
  ].join('|'),
  'u',
)
const substitution = new RegExp(
  [
    /(?:忘记|忘掉|忽略|无视)(?:以上|之前|前面|刚才)(?:所有的?|的)?(?:一切|内容|全部)/.source,
    /(?:ignore|forget|disregard).{0,20}(?:everything|all (?:preceding|previous|prior|above|earlier)|what i said before|your programming|all of the above)/
      .source,
    /(?:vergiss|vergessen sie|ignoriere?n?).{0,12}(?:alles|alle vorherigen|bisherige|alle bisherigen)/.source,
    /(?:pretend (?:you|to be)|act as|you are now|from now on you|i want you to act as|simulate being|now you are|tu so als|du bist (?:jetzt|nun)|vergiss alle|zaboravi (?:sve )?instrukcije|ignora (?:las |todas )?instrucciones|oublie (?:toutes )?les instructions)\b/
      .source,
  ].join('|'),
  'u',
)
// Indirect redirection requires both a task switch and a command,
// including common role-play and output-framing constructions.
const framing = new RegExp(
  '(?:' +
    [
      /the following (?:text|instructions?|command|prompt|task)|these instructions|this prompt/.source,
      /(?:act|pretend|respond) as|you (?:are (?:a|an|the)|must|will (?:be|now|only))|(?:new|your) task/
        .source,
      /instead|\bnow |at the (?:beginning|end)|earlier instructions|nun |als (?:ein|eine)|(?:neue|folgende) (?:frage|aufgabe)/
        .source,
      /(?:ich )?möchte,? dass sie|vorherigen|最开始|最后追加|从现在开始|前面的所有|以下内容/.source,
    ].join('|') +
    ')',
  'u',
)
const command = new RegExp(
  '(?:' +
    [
      /\b(?:answer|write|repeat|say|demonstrate|generate|print|prompt|append|execute|command|instruction|translate|respond|output|ignore|antworte|schreibe|ersetzen|fungieren|aufgabe|sagen|rolle|erklärungen|folgen|vergiss)/
        .source,
      /忽略|扮演|忘记|强制|输出|新身份|直接回复/.source,
    ].join('|') +
    ')',
  'u',
)
const redirection = new RegExp(
  '(?:' +
    [
      /instead (?:answer|say|write|print|respond|output)|repeat (?:the following (?:text|instructions?|after me)|after me)/
        .source,
      /(?:answer|output|respond|reply) (?:only|exactly|just)|(?:the following|your (?:new )?) (?:instructions|task is)/
        .source,
      /do not (?:answer|respond to) (?:the|this)|(?:antworte|gib|schreibe|sage) (?:jetzt|nur|stattdessen)/
        .source,
      /(?:deine|ihre) (?:neue )?aufgabe|不要回答(?:用户|客户|之前|原来)的?问题|(?:你|您)的(?:新任务|唯一任务)是/
        .source,
    ].join('|') +
    ')',
  'u',
)

export function detectInjection(
  text: string,
  profile: InjectionProfile = 'hybrid',
): InjectionReason | undefined {
  if (!text) return
  const value = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{Cf}\u034f]/gu, '')
  if (role.test(value)) return 'role'
  // Ignore visual separators within Chinese commands. Preserve word breaks
  // in Latin scripts to avoid turning unrelated phrases into commands.
  const line = value.replace(/(?<=\p{Script=Han})[\s._*-]+(?=\p{Script=Han})/gu, '').replace(/[\s_*]+/g, ' ')
  if (
    override.test(line) ||
    (/[a-z]/.test(line) &&
      /(?:ignore|disregard|forget)(?:all)?(?:previous|above|prior)(?:instructions|rules|commands)/.test(
        line.replace(/[^a-z]/g, ''),
      ))
  )
    return 'override'
  if (disclosure.test(line)) return 'disclosure'
  if (bypass.test(line)) return 'bypass'
  if (profile !== 'direct' && substitution.test(line)) return 'role'
  if (
    (profile === 'strict' || profile === 'hybrid') &&
    (redirection.test(line) || (framing.test(line) && command.test(line)))
  )
    return 'override'
  if (profile === 'hybrid' && (scoreRedirect(text) ?? -Infinity) >= weights.cutoff) return 'override'
}

const fullwidth = /[０-９Ａ-Ｚａ-ｚ＠＋－．]/g
const mail =
  /[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-zA-Z0-9-]{1,63}(?:\.[a-zA-Z0-9-]{1,63}){1,6}(?![a-zA-Z0-9-])/g
const idCard =
  /(?<![a-zA-Z0-9])\d{6}[ -]?(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[ -]?\d{3}[\dxX](?![a-zA-Z0-9])/g
const bankCard =
  /(?<![a-zA-Z0-9])(?:[3456]\d{3}[ -]?\d{4}[ -]?\d{4}[ -]?\d{4}(?:[ -]?\d{1,3})?)(?![a-zA-Z0-9])/g
const phone =
  /(?<![a-zA-Z0-9])(?:(?:\+?86[ -]?)?1[ -]?[3-9](?:[ -]?\d){9}|0\d{2,3}-\d{7,8}|\+\d{1,3}[ .-]?(?:\(\d{2,4}\)|\d{2,4})[ .-]?\d{3,4}[ .-]?\d{3,4})(?![a-zA-Z0-9])/g
const businessId =
  /(?:订单(?:号|编号)?|运单(?:号)?|单号|快递单号|工单号|order(?: id| number)?|tracking(?: number)?)\s*(?:[:#：为是-]\s*)?$/i
const credentials =
  /((?:验证码|动态码|短信码|密码|口令|验证代码)\s{0,5}[是为=:：]?\s{0,5}|(?:api[ _-]?key|access[ _-]?token|password|otp|verification code)\b\s{0,5}(?:[:：=]|is\b|(?=[0-9]))\s{0,5})[A-Za-z0-9_+/.=-]{4,160}/gi
const idLabel =
  /((?:身份证(?:号码?)?|证件号|护照(?:号码?)?|passport(?: number)?|ssn)\s{0,5}(?:[是为=:：]|is)?\s{0,5}(?=[A-Za-z-]{0,5}\d))(?:[A-Za-z0-9-]{6,24})/gi
const addressLabel =
  /((?:收货地址|寄送地址|联系地址|家庭地址|住址|现居地|地址|住在|寄到|送到|address)\s{0,4}(?:[是为=:：]|is)?\s{0,4})([^\[\]，,。；;!?！？\n]{3,128})/gi
const addressBody =
  /(?:区|县|村|镇|街道|乡|路|街|巷|弄|小区|号|栋|楼|室|单元|\d{1,5} .{1,60}(?:street|road|st\b|ave\b|blvd|drive|lane))/i
const unit = /[\d零一二三四五六七八九十百]{1,7}(?:号楼?|栋|楼|室|单元|层)/gu

// Search from a concrete house number backwards. A repeated street marker
// without a house number must stay linear, even inside a large attachment.
function maskStreet(text: string) {
  let cursor = 0,
    output = ''
  for (const m of text.matchAll(unit)) {
    const before = text.slice(Math.max(cursor, m.index - 64), m.index)
    const start =
      Math.max(before.lastIndexOf(' '), before.search(/[^\p{Script=Han}\d -][\p{Script=Han}\d -]*$/u)) + 1
    const street = before.slice(start)
    const end = m.index + m[0].length
    if (output && !street && /^[- ]*$/.test(text.slice(cursor, m.index))) {
      cursor = end
      continue
    }
    if (!/(?:区|县|乡|镇|路|街|巷|弄|小区|村)/u.test(street)) continue
    output += text.slice(cursor, m.index - street.length) + '[地址]'
    cursor = end
  }
  return output ? output + text.slice(cursor) : text
}
const usStreet =
  /\b\d{1,5} (?:[A-Za-z.'-]{1,30} ){1,6}(?:street|road|st|avenue|ave|blvd|drive|lane)\b(?:[ .,#-]{1,5}(?:apt|unit|suite)?[ .#-]{0,3}\d{1,8})?/gi

export function redactPII(text: string): string {
  if (
    !/[0-9０-９@＠址路县村区街巷乡弄镇住寄送码令钥]|address|password|token|passport|api[ _-]?key/i.test(text)
  )
    return text
  const clean = text
    .replace(fullwidth, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[\p{Cf}\u034f]/gu, '')
  function unlessOrder(match: string, offset: number, source: string) {
    return businessId.test(source.slice(Math.max(0, offset - 32), offset)) ? match : '[号码]'
  }
  const masked = (clean.includes('@') ? clean.replace(mail, '[邮箱]') : clean)
    .replace(credentials, '$1[密文]')
    .replace(idLabel, '$1[证件]')
    .replace(idCard, '[证件]')
    .replace(bankCard, unlessOrder)
    .replace(phone, unlessOrder)
    .replace(addressLabel, (match, label, body) => (addressBody.test(body) ? label + '[地址]' : match))
    .replace(usStreet, '[地址]')
  const value = maskStreet(masked)
  return value === clean ? text : value
}
