import type { EvidenceCheck, Match } from '../knowledge.ts'
import { claim, claimShape, lineBreak, redactPII } from './turnSafety.ts'

type Row = EvidenceCheck['claims'][number]
const maxClaims = 24,
  maxHits = 32,
  maxSentence = 512
const question =
  /[?？]$|(?:吗|呢|么)[。！!.]?$|^(?:请问|如何|怎么|是否|可否|能否|有没有|为什么|何时|多少|多久|what |when |where |why |how |can |does |is |are )/i
const incomplete =
  /[…⋯]|\.{2,}|^[,，、:：]|[,，、:：]$|^(?:[A-Z0-9._-]+|[零一二两三四五六七八九十百\d]+(?:个?工作日|个?月|天|年|小时|元))$/i
const receipt =
  /(?:您的?|你的?|这笔|该笔|本次)(?:订单|款项|退款|申请|交易|快递|包裹)(?:状态为?|现|已经|已|正在)|(?:已|已经)(?:原路)?(?:返回|返还|退至|退到|办妥|送达|审核通过|受理|完成办理)|\b(?:your|the) (?:order|refund|payment|request) (?:is|has been|was)\b/i
// A separate sentence can limit an otherwise universal-looking rule.
const qualification =
  /[:：]$|^(?:限于|仅限|只限|适用(?:于|范围)|不适用|但|除外|例外|上述|以上|仅适用|条件|前提|另须|仅针对|须同时|不包括|不含|注意|注[:：]|except |only |unless )|(?:除外|不适用|为准)[。.]?$/i
const sensitive = (text: string) =>
  redactPII(text) !== text ||
  /(?:姓名|收件人|联系人|家庭住址|收货地址)\s*[:：是为]\s*\p{L}{2,}/u.test(text) ||
  /(?:订单号|运单号|工单号|快递单号|order (?:id|number))\s*(?:[:：#为是-]\s*)?[A-Za-z0-9-]{5,}|(?:\d[ \t\r\n-]*){10}\d/i.test(
    text.normalize('NFKC').replace(/[\p{Cf}\u034f]/gu, ''),
  )

function sentences(text: string, limit: number) {
  const parts: string[] = []
  for (const [line] of text.matchAll(lineBreak)) {
    for (const phrase of line.split(/(?<=\.)\s+(?=[A-Z])/)) {
      const value = phrase.trim()
      if (value) parts.push(value)
      if (parts.length > limit) return parts
    }
  }
  return parts
}

// Only a whole sentence can support an answer. Keep internal punctuation,
// product codes, case, word boundaries and every condition in the literal.
function literal(text: string) {
  return text
    .replace(/[。.!！;；]$/, '')
    .replace(/，/g, ',')
    .replace(/：/g, ':')
    .replace(/\s+/g, ' ')
    .trim()
}

function inScope(text: string, headings: readonly string[]) {
  return headings.every((heading) => {
    const scope = literal(heading).replace(/(?:规则|政策|说明|指南|条款|须知)$/, '')
    if (!scope || /^(?:常见问题|售后服务|售后|产品|客服|退换货)$/.test(scope)) return true
    const i = text.indexOf(scope)
    if (i < 0 || /[非不]/.test(text.charAt(i - 1))) return false
    // X10 must not match X100 or AX10.
    if (/^[A-Za-z0-9]/.test(scope) && /[A-Za-z0-9_-]/.test(text.charAt(i - 1))) return false
    return !/[A-Za-z0-9]$/.test(scope) || !/[A-Za-z0-9_-]/.test(text.charAt(i + scope.length))
  })
}

// Preserve case and punctuation in model codes. A different subject can
// never be support or counter-evidence, even when the values coincide.
function products(text: string) {
  return text.match(/(?<![a-z\d_-])[a-z][a-z\d_-]*\d[a-z\d_-]*/gi)?.join(' ') ?? ''
}

// The reply guard normalizes equivalent measures and business wording. Its
// looser key is for detecting opposing statements only, never for support.
function describe(text: string) {
  const exact = literal(text)
  if (!exact || question.test(text) || incomplete.test(exact)) return
  const fact = claim(text)
  if (fact === 'action' || receipt.test(text)) return 'action'
  const value = (fact?.key ?? exact)
    .replace(/暂时?不(?=提供|受理|支持|允许|接受)/g, '不')
    .replace(/不支持|不允许|不可以|不能|禁止|不可(?!能)|不予(?=退货|退款|换货)/g, '不支持')
    .replace(/允许|可以|可(?=办理|申请|享受|退款|退货|换货)/g, '支持')
    .replace(/不需要|不必/g, '无需')
    .replace(/必须|(?<!无)需(?!要)/g, '需要')
    .replace(/(?:无|没有)(?=折扣|优惠)/g, '不享受')
    .replace(
      /(?:由)?(买家|卖家|商家|顾客|消费者|用户|客户|平台|双方)(?:负责)?(?:承担|支付|负担)((?:退货|退换货|换货|寄回|寄出)?(?:运费|邮费))/g,
      '$2由$1承担',
    )
    .replace(
      /(运费|邮费)(?:由)?(买家|卖家|商家|顾客|消费者|用户|客户|平台|双方)(?:负责)?(?:承担|支付|负担)/g,
      (_, fee, payer) =>
        fee + '由' + payer.replace(/卖家/, '商家').replace(/顾客|消费者|客户|用户/, '买家') + '承担',
    )
  const dated = value.replace(
    /(?<![a-z0-9_-])(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|(?:\d{4}年)?\d{1,2}个?月\d{1,2}[日号])(?![a-z0-9_-])/gi,
    '#date',
  )
  const shape = claimShape(dated)
    .replace(/不(?=提供|接受|享受|包含|受理|收取|退货|退款|换货|免运费|包邮|免费)/g, '')
    .replace(/\bnot /gi, '')
    .replace(/(is|are|was|were|can|will|does|do)not/gi, '$1')
    .replace(/#(?:工作日|自然日|天)/g, '#日')
    .replace(/(运费|邮费)由(?:买家|商家|平台|双方)承担/g, '$1由?承担')
  return { exact, value, shape }
}

export function checkEvidence(
  answer: string,
  hits: readonly Match[],
  review = false,
  exclude?: (source: Match) => boolean,
): EvidenceCheck {
  const claims: Row[] = []
  const result: EvidenceCheck = { verdict: 'insufficient', supported: 0, total: 0, claims, truncated: false }
  if (answer.length > 12000) return { ...result, verdict: 'review', reason: 'coverage', truncated: true }
  // Check before segmentation, so split identifiers never escape in fragments.
  if (sensitive(answer)) {
    claims.push({ text: '', status: 'sensitive', evidence: [] })
    return { ...result, total: 1, verdict: 'review' }
  }
  type Target = { row: Row; fact: Exclude<ReturnType<typeof describe>, string | undefined> }
  const pending = new Map<string, Target[]>()
  const restricted = new Set<Row>()
  for (const text of sentences(answer, maxClaims)) {
    if (claims.length === maxClaims || text.length > maxSentence) {
      result.truncated = true
      break
    }
    const row: Row = { text, status: 'insufficient', evidence: [] }
    claims.push(row)
    const fact = describe(text)
    if (fact === 'action') {
      row.status = 'action'
      review = true
    } else if (fact) {
      const code = products(text)
      const targets = pending.get(code)
      if (targets) targets.push({ row, fact })
      else pending.set(code, [{ row, fact }])
    }
  }
  result.total = claims.length
  let remaining = 32000,
    lines = 256
  for (let hit = 0; pending.size && hit < hits.length; hit++) {
    if (hit >= maxHits) {
      result.truncated = true
      break
    }
    if (exclude?.(hits[hit])) continue
    const { title, passage, location } = hits[hit]
    const headings = location?.headings ?? []
    if (
      passage.length > remaining ||
      title.length > 512 ||
      headings.length > 8 ||
      headings.some((h) => h.length > 256)
    ) {
      result.truncated = true
      break
    }
    remaining -= passage.length
    if (location?.partial) {
      result.reason = 'partial'
      review = true
      continue
    }
    if (sensitive(passage)) {
      review = true
      continue
    }
    const parts = sentences(passage, lines)
    lines -= parts.length
    if (lines < 0) {
      result.truncated = true
      break
    }
    // A verbatim passage can carry its own restrictions. Copying a single
    // sentence without the attached exception is insufficient.
    const qualifiers =
      parts.length > 1 && !answer.includes(passage.trim()) ? parts.filter((s) => qualification.test(s)) : []
    const titleCode = products(title)
    for (const quote of parts) {
      if (quote.length > maxSentence) {
        result.truncated = true
        continue
      }
      const code = products(quote)
      const targets = pending.get(code)
      if (!targets || (titleCode && !titleCode.includes(' ') && titleCode !== code)) continue
      if (!inScope(quote, headings)) continue
      if (qualifiers.some((s) => s !== quote)) {
        const exact = literal(quote)
        for (const { row, fact } of targets) if (exact === fact.exact) restricted.add(row)
        continue
      }
      const source = describe(quote)
      if (!source || source === 'action') continue
      for (const { row, fact } of targets) {
        const support = source.exact === fact.exact
        if (!support && (source.shape !== fact.shape || source.value === fact.value)) continue
        const relation = support ? 'supports' : 'contradicts'
        // Retain one witness per relation. Never stop searching at a match.
        if (row.evidence.some((e) => e.relation === relation)) continue
        row.evidence.push({ hit, quote, relation })
        if (!support) row.status = 'conflict'
        else if (row.status === 'insufficient') row.status = 'supported'
      }
    }
  }
  // A matching answer in another hit must not hide an omitted restriction.
  if (claims.some((c) => restricted.has(c) && c.status === 'supported')) {
    review = true
    result.reason = 'scope'
  }
  result.supported = claims.filter((c) => c.status === 'supported').length
  if (result.truncated) result.reason = 'coverage'
  if (review || result.truncated) result.verdict = 'review'
  else if (claims.some((c) => c.status === 'conflict')) result.verdict = 'conflict'
  else if (result.supported && result.supported === result.total) result.verdict = 'supported'
  return result
}
