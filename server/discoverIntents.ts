import { createHash, hash } from 'node:crypto'
import type { BadCase } from '../badcases.ts'
import type { DiscoveryConfig, DiscoveryGroup, DiscoveryReport, DiscoverySample } from '../intentDiscovery.ts'
import { correctionFor } from '../intentDiscovery.ts'
import type { Intent, IntentRule, Message, State } from '../shared.ts'
import { speechKey } from '../speech.ts'
import { actionPrefix, englishAction, englishDenial } from '../intentTerms.ts'

const maxGroups = 40
const maxSamples = 5
const maxKeywords = 8
// They remain discoverable, but the object alone cannot distinguish issuing
// from downloading, or editing from looking up the recipient.
export const ambiguousObject = /^(?:invoice|recipient|发票|收件人)$/
const resolved = new Set(['unknown', 'completed', 'matched', 'blocked', 'missing', 'failed'])
const chatter =
  /^(?:嗯+|哦+|好[的吧啊]?|知道了|收到|明白了?|谢谢你?|多谢|没事了?|你好|您好|在吗|再见|hi|hey|hello|yes|no|ok(?:ay)?|thanks?|thankyou|bye)$/i

// Strip references *before* extracting terms. Never put original messages,
// attachments, labels or free-form bad-case notes into the persisted report.
function scrub(text: string) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{Cf}\p{Cc}\s]+/gu, ' ')
    .replace(/(?:https?:\/\/|www\.)[^\s，。！？]+|[\p{Script=Han}]{1,32}@[a-z0-9.-]+/gu, ' ')
    .replace(/(?:bearer|password|secret|token|api[-_ ]?key|密码|口令|验证码|密钥)\s*[:=]?\s*[\w.-]+/g, ' ')
    .replace(/(?:我叫|我是|姓名|联系人|称呼)\s*[:=]?\s*[\p{Script=Han}]{2,4}(?=[\s,。!，]|$)/gu, ' ')
    .replace(
      /(?:订单号(?:码)?|快递单号|运单号|单号|手机号(?:码)?|电话|order\s*(?:number|id)|phone)\s*[:#=]?\s*(?=[a-z-]*\d)/g,
      ' ',
    )
    .replace(/[a-z0-9_@./+-]+/g, (s) => (/^[a-z]{1,20}\.?$/.test(s) ? s : ' '))
    .replace(/[\p{N}]+|[一二三四五六七八九十零〇幺两]{3,}/gu, ' ')
}

type Topic = { title: string; keywords: string[]; negative: boolean; variant?: string }

const aliases: Record<string, string> = {
  改: '修改',
  查: '查询',
  查看: '查询',
}
const forms: Record<string, string[]> = {
  修改: ['修改', '更改', '变更', '改'],
  查询: ['查询', '查看', '查'],
  开具: ['开具', '开'],
}

// The matcher uses literal substrings. Keep the action in every proposed
// expression, including inverted questions. Only reconstruct known grammar
// around the scrubbed object, never copy a free-form example into a rule.
function observedExpression(text: string, action: string, object: string) {
  const at = text.indexOf(object)
  if (at < 0) return
  const before = text.slice(0, at)
  const after = text.slice(at + object.length)
  const measure = before.match(/(?:一个|一张|一份|一下子?|个|张|下|我的)$/)?.[0] ?? ''
  const question = after.match(/^(?:该|要)?(?:怎么|如何|怎样)(?:才能|才可以|能|才|去)?/)?.[0]
  const verbs = action === '开具' && object === '发票' ? ['开具', '开', '申请'] : (forms[action] ?? [action])
  for (const verb of verbs) {
    if (before.endsWith(verb + measure)) return verb + measure + object
    if (question && after.startsWith(question + verb)) return object + question + verb
  }
}

function addVariant(keywords: string[], variant: string, fixed: number) {
  if (keywords.includes(variant)) return
  // Keep the canonical title and aliases first. A deterministic bound makes a
  // rescan independent of the order in which sessions were loaded.
  let pos = fixed
  while (pos < keywords.length && keywords[pos] < variant) pos++
  if (pos >= maxKeywords) return
  keywords.splice(pos, 0, variant)
  if (keywords.length > maxKeywords) keywords.pop()
}
const plural: Record<string, string> = {
  refunds: 'refund',
  returns: 'return',
  invoices: 'invoice',
  orders: 'order',
}
const enAliases: Record<string, string> = {
  edit: 'change',
  modify: 'change',
  update: 'change',
  getting: 'get',
  obtain: 'get',
  request: 'get',
  issue: 'get',
  check: 'track',
}
const fillers = new Set(
  'hi hey hello please kindly thanks thank you i me my we our to for can could would should may do does is are the a an this that how what where want need like help with us'.split(
    ' ',
  ),
)

function englishTopic(clean: string, negative: boolean): Topic | undefined {
  const input = clean.replace(/\b(?:i|we)['’]d\b/g, '').replace(/['’]/g, '')
  const terms = [...input.matchAll(/[a-z]+/g)].filter((m) => !fillers.has(m[0]))
  if (!terms.length || terms.length > 5) return
  const words = terms.map(([w]) => (Object.hasOwn(plural, w) ? plural[w] : w))
  const first = terms[0][0]
  const between = terms.length > 1 ? input.slice(terms[0].index + first.length, terms[1].index) : ''
  // "Issue with my invoice" is a problem report, not a request to issue one.
  const problem = first === 'issue' && /^ with /.test(between)
  if (problem) words[0] = 'issue with'
  else if (Object.hasOwn(enAliases, first)) words[0] = enAliases[first]
  let variant: string | undefined
  if (!negative && terms.length === 2 && englishAction.test(first)) {
    // Only reinsert observed, explicitly allowed function words. Never
    // retain arbitrary text between the verb and its object.
    const bridge = problem ? between.slice(' with'.length) : between
    if (/^ (?:(?:me|us) )?(?:(?:a|an|the|my|our|this|that) )?$/.test(bridge))
      variant = first + between + terms[1][0]
  }
  if (!negative && words.length === 1 && words[0] === 'invoice') {
    const request = input.match(/\b(?:need|want) (?:(?:an|the|my) )?invoices?\b/)
    if (request) {
      words.unshift('get')
      variant = request[0]
    }
  }
  const title = words.join(' ')
  if (
    title.length < 3 ||
    title.length > 42 ||
    chatter.test(title) ||
    /^(?:get|track|change|need|want|dont|help)$/.test(title)
  )
    return
  return { title, keywords: [title], negative, variant }
}

// Reorder the action around a question word, not arbitrary characters.
// Unknown product names can match without a dictionary or a fuzzy search.
function topic(text: string): Topic | undefined {
  let s = scrub(text)
  // Long narratives rarely describe just one request. Do not turn a
  // truncated prefix into a misleading label or omit a later negation.
  if (s.length > 160) return
  if (
    /(?:住址|住在|省.{1,12}市|路.{0,6}号|街道|门牌|邮编|(?:收件人|收货人|地址|姓名|联系人|名字)\s*[:=是叫为]|my name is|i am [a-z]+ [a-z]+|address\s*(?:[:=]|is)|\b(?:street|avenue|road)\b)/i.test(
      s,
    )
  )
    return
  s = s.replace(/能不能|可不可以|有没有|是否可以|能否|可否/g, '')
  const negative = /[不没别勿无未拒]/.test(s) || englishDenial.test(s)
  if (!/\p{Script=Han}/u.test(s)) return englishTopic(s, negative)
  // Keep object, intent and polarity. In particular, refunding money,
  // returning goods and a request *not* to return them are distinct.
  s = s
    .replace(/[^\p{Script=Han}a-z]/gu, '')
    .replace(
      /麻烦(?:你们?|您)?|请问一下|请问|帮(?:我|忙)|给我|我想知道|我想要?|我需要|我要|我希望|你们|能帮我|您好|你好|谢谢|一下子?|(?<!申)请|可以|是否|想要/g,
      '',
    )
    .replace(/^(?:能|想|要|我|需要)+/, '')
    .replace(/(?:吗|嘛|呢|啊|吧|呀|哇|啦|了|行不行)+$/, '')
    .replace(/(?:该|要)?(?:怎么|如何|怎样)(?:才能|才可以|能|才|去)?/g, '|')
    .replace(/(?:更改|变更)/g, '修改')
    .replace(/(?:一张|一个|个|一份|(?<=开|开具)张|(?<=改|查|看|下载|开)下)(?=发票|收件人|地址|订单)/g, '')
    .replace(/^(?:不用|不需要|不想要?|不要|别给我|别|无需|请勿)/, '不要')
  if (s.includes('|')) {
    const [object, verb, extra] = s.split('|')
    if (extra === undefined && object && verb) s = verb + object
    else s = s.replaceAll('|', '')
  }
  s = s
    .replace(/^(.{2,12})(修改|改|开|激活|兑换|下载)$/, '$2$1')
    .replace(/^(?:开票|开发票|申请发票)$/, '开具发票')
    .replace(/^申请(退款|退货|换货)$/, '$1')
  const verb = s.match(actionPrefix)?.[0]
  const object = verb ? s.slice(verb.length).replace(/^(?:一个|个|一下)/, '') : s
  if (!object || object.length > 14 || (!verb && object.length < 2) || chatter.test(object)) return
  const action = verb ? aliases[verb] || verb : ''
  const title = action + object
  if (
    /^(?:帮忙|咨询|问题|问问|怎么办|处理|这个|那个|什么|为什么|不知道|不需要|不要|帮我|解决|客服|请问)$/.test(
      title,
    )
  )
    return
  const subject: Topic = { title, keywords: [title], negative }
  if (!negative && action && object.length >= 2) {
    if (action === '开具') {
      subject.keywords.push('开' + object)
      if (object === '发票') subject.keywords.push('开票')
    }
    if (action === '修改') subject.keywords.push('改' + object)
    subject.variant = observedExpression(text, action, object)
  }
  return subject
}

type Turn = { input: Message; intents: Intent[]; answered: boolean; invalid: boolean }
type Bucket = Omit<DiscoveryGroup, 'id' | 'samples'> & {
  lastSession: string
  samples: (DiscoverySample & { time: number })[]
  suggestions?: Map<string, number>
  manual: boolean
  fingerprints: string[]
}

function addSample(bucket: Bucket, sample: DiscoverySample, time: number) {
  const samples = bucket.samples
  const i = samples.findIndex(
    (s) =>
      time > s.time ||
      (time === s.time &&
        (sample.sessionId < s.sessionId ||
          (sample.sessionId === s.sessionId && sample.messageId < s.messageId))),
  )
  if (i < 0 && samples.length >= maxSamples) return
  samples.splice(i < 0 ? samples.length : i, 0, { ...sample, time })
  if (samples.length > maxSamples) samples.pop()
}

function sortGroups(a: DiscoveryGroup, b: DiscoveryGroup) {
  return b.count - a.count || b.lastAt - a.lastAt || a.id.localeCompare(b.id)
}

export function skippedInputs(state: State) {
  // On interruption the UI keeps the partial text, marked non-streaming.
  // The corresponding generation still never produced a completed answer.
  const skipped = new Set<string>()
  for (const e of state.events) {
    if (e.type === 'interaction.backchannel' && e.data.messageId)
      skipped.add(e.sessionId + '\0' + e.data.messageId)
    if (
      (e.type === 'runtime.interrupted' || e.type === 'runtime.recovered') &&
      e.data.generation &&
      e.data.turnId
    )
      skipped.add(e.sessionId + '\0' + e.data.turnId)
  }
  return skipped
}

export function skipDiscoveryInput(input: Message, sessionId: string, skipped: Set<string>) {
  return (
    input.caseInfo?.interrupted === true ||
    input.caseInfo?.backchannel === true ||
    input.caseInfo?.playbackPause === true ||
    (skipped.size > 0 && skipped.has(sessionId + '\0' + input.id))
  )
}

export function discoverIntents(
  state: State,
  config: DiscoveryConfig,
  now: number,
  focusId?: string,
): DiscoveryReport {
  const since = now - config.lookbackDays * 86400000
  const report: DiscoveryReport = { scanned: 0, candidates: 0, qualified: 0, truncated: false, groups: [] }
  const cases = new Map<string, BadCase>()
  for (const item of state.badCases || []) {
    if (item.sessionId && item.messageId && item.cause === 'intent' && item.expected.trim())
      cases.set(item.sessionId + '\0' + item.messageId, item)
  }
  const short = new Set(state.interruption.backchannels.map(speechKey))
  const skipped = skippedInputs(state)
  const busy = new Set<string>()
  for (const t of state.tasks)
    if (!['completed', 'cancelled', 'failed'].includes(t.status)) busy.add(t.sessionId + '\0' + t.intentId)
  const rules = state.rules
    .filter((r) => r.enabled)
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
  const byType = new Map<string, IntentRule>(),
    byTerm = new Map<string, IntentRule>()
  for (const rule of rules) {
    if (!byType.has(rule.type)) byType.set(rule.type, rule)
    for (const word of rule.keywords) {
      const key = speechKey(word)
      if (!byTerm.has(key)) byTerm.set(key, rule)
    }
  }
  const buckets = new Map<string, Bucket>()
  // Exact short repeats are common. Cache only the lexical analysis, for
  // this scan only. Each turn still has its own labels, votes and digest.
  const topics = new Map<string, Topic | null>()
  // Review only needs one original group. Skip unrelated sessions and
  // topics before materializing buckets. Still verify the full key (including
  // polarity) below, even when the original group is no longer in the top 40.
  const focus = focusId ? state.intentDiscovery?.last?.groups.find((g) => g.id === focusId) : undefined
  // Only one session's response and intent indexes are live at a time.
  // Delayed replies are matched by turnId, never by the nearest timestamp.
  for (const session of state.sessions) {
    if (session.demo || session.sandbox || session.simulation) continue
    if (focus && session.agentId !== focus.agentId) continue
    const turns = new Map<string, Turn>()
    let previous: Turn | undefined
    for (const input of session.messages) {
      if (input.role === 'user') {
        previous = undefined
        if (
          input.createdAt < since ||
          input.createdAt > now ||
          input.streaming ||
          session.pendingReply?.turnId === input.id ||
          skipDiscoveryInput(input, session.id, skipped) ||
          !input.text.trim()
        )
          continue
        previous = { input, intents: [], answered: false, invalid: false }
        turns.set(input.id, previous)
      } else {
        const turn = input.turnId ? turns.get(input.turnId) : input.role !== 'system' ? previous : undefined
        if (!turn) continue
        if (input.streaming) turn.invalid = true
        else turn.answered = true
      }
    }
    if (!turns.size) continue
    for (const intent of session.intents) {
      const turn = intent.messageId && turns.get(intent.messageId)
      if (!turn) continue
      if (!resolved.has(intent.status) || (busy.size && busy.has(session.id + '\0' + intent.id)))
        turn.invalid = true
      else turn.intents.push(intent)
    }
    for (const { input, intents, invalid, answered } of turns.values()) {
      if (invalid || !answered || !intents.length) continue
      const cached = topics.get(input.text)
      if (cached === undefined) {
        const clean = speechKey(input.text)
        if (clean.length < 2 || short.has(clean) || chatter.test(clean)) continue
      }
      report.scanned++
      const issue = cases.get(session.id + '\0' + input.id)
      const expected = issue?.agentId === session.agentId ? issue.expected : undefined
      const actual = intents.map((i) => i.type)
      const correction = expected ? correctionFor(expected, actual) : undefined
      const low =
        config.includeLowConfidence &&
        intents.find((i) => i.confidence >= 0 && i.confidence < config.lowConfidence / 100)
      const reason = correction
        ? 'corrected'
        : intents.some((i) => i.type === 'unknown' || i.status === 'unknown')
          ? 'unmatched'
          : low
            ? 'lowConfidence'
            : undefined
      if (!reason) continue
      const subject = cached === undefined ? topic(input.text) : cached
      if (cached === undefined && input.text.length <= 160) {
        if (topics.size >= 256) topics.clear()
        topics.set(input.text, subject ?? null)
      }
      if (!subject || (focus && subject.title !== focus.title)) continue
      report.candidates++
      const key = JSON.stringify([session.agentId, subject.negative, subject.title])
      let bucket = buckets.get(key)
      if (!bucket) {
        bucket = {
          agentId: session.agentId,
          title: subject.title,
          keywords: ambiguousObject.test(subject.title) ? [] : [...subject.keywords],
          count: 0,
          sessions: 0,
          lastSession: '',
          lastAt: input.createdAt,
          corrected: 0,
          unmatched: 0,
          lowConfidence: 0,
          samples: [],
          manual: false,
          fingerprints: [],
        }
        buckets.set(key, bucket)
      }
      if (subject.variant) addVariant(bucket.keywords, subject.variant, subject.keywords.length)
      bucket.count++
      bucket[reason]++
      bucket.lastAt = Math.max(bucket.lastAt, input.createdAt)
      if (session.id !== bucket.lastSession) {
        bucket.sessions++
        bucket.lastSession = session.id
      }
      addSample(bucket, { sessionId: session.id, messageId: input.id, reason }, input.createdAt)
      // Fingerprint every contributing turn, even those beyond the five
      // display samples. Never retain raw text, labels or free-form notes.
      bucket.fingerprints.push(
        hash(
          'sha256',
          JSON.stringify([
            session.id,
            input.id,
            input.createdAt,
            input.text,
            actual,
            reason,
            expected,
            !correction && !subject.negative && low ? low.type : undefined,
          ]),
        ),
      )
      if (correction) {
        const counts: NonNullable<DiscoveryGroup['corrections']> = (bucket.corrections ??= {})
        counts[correction.kind] = (counts[correction.kind] ?? 0) + 1
        if (!bucket.manual) {
          bucket.suggestions?.clear()
          bucket.manual = true
        }
      }
      const target = correction?.target || (!bucket.manual && !subject.negative && low ? low.type : undefined)
      const rule = target && byType.get(target)
      if (rule) {
        const votes = (bucket.suggestions ??= new Map())
        votes.set(rule.id, (votes.get(rule.id) ?? 0) + 1)
      }
    }
  }
  // A frequently seen topic can remain in the window long after a review.
  // Reserve the limited display slots for pending work before backfilling
  // with resolved groups. Match the review lifetime used by the scheduler.
  const reviewed = new Set<string>()
  const existing = new Set(state.rules.map((r) => r.id))
  const cutoff = now - state.settings.retentionDays * 86400000
  for (const review of state.intentDiscovery?.reviews ?? []) {
    if (
      review.at >= cutoff &&
      (review.status === 'ignored' || (review.ruleId && existing.has(review.ruleId)))
    )
      reviewed.add(review.id)
  }
  const prefer = (a: DiscoveryGroup, b: DiscoveryGroup) =>
    Number(reviewed.has(a.id)) - Number(reviewed.has(b.id)) || sortGroups(a, b)
  for (const [key, b] of buckets) {
    if (b.count < config.minCount || b.sessions < config.minSessions) continue
    report.qualified++
    let suggested: string | undefined,
      best = 0
    for (const [id, n] of b.suggestions ?? []) {
      if (n > best) {
        suggested = id
        best = n
      } else if (n === best) suggested = undefined
    }
    if (!b.manual && !suggested) {
      for (const word of b.keywords) {
        const rule = byTerm.get(speechKey(word))
        if (rule) {
          suggested = rule.id
          break
        }
      }
    }
    const id = createHash('sha256').update(key).digest('hex').slice(0, 24)
    if (focusId !== undefined && id !== focusId) continue
    const group: DiscoveryGroup = {
      id,
      evidence: createHash('sha256').update(id).update(b.fingerprints.sort().join('')).digest('hex'),
      ...(b.corrections && { corrections: b.corrections }),
      agentId: b.agentId,
      title: b.title,
      keywords: b.keywords,
      count: b.count,
      sessions: b.sessions,
      lastAt: b.lastAt,
      unmatched: b.unmatched,
      lowConfidence: b.lowConfidence,
      corrected: b.corrected,
      samples: b.samples.map(({ sessionId, messageId, reason }) => ({ sessionId, messageId, reason })),
      ...(suggested && { ruleId: suggested }),
    }
    const pos = report.groups.findIndex((g) => prefer(group, g) < 0)
    if (pos < 0 && report.groups.length === maxGroups) continue
    report.groups.splice(pos < 0 ? report.groups.length : pos, 0, group)
    if (report.groups.length > maxGroups) report.groups.pop()
  }
  report.truncated = report.qualified > report.groups.length
  report.groups.sort(sortGroups)
  return report
}
