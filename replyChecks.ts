import type { Sample } from './evidence.ts'

export type ReplyCheck = {
  id: string
  name: string
  type: 'includes' | 'excludes' | 'minLength' | 'maxLength' | 'reference' | 'ai' | 'answer' | 'aiLabel'
  answerMode?: 'exact' | 'all' | 'any'
  intentSource?: 'observed' | 'expected' | 'preferExpected'
  labels?: string[]
  acceptedLabels?: string[]
  value: string
  threshold?: number
  whenIntent?: string
  sensitive?: boolean
  enabled?: boolean
}
export type CheckStatus = 'pass' | 'fail' | 'unknown' | 'skip'
export function isLocalCheck(check: ReplyCheck) {
  return check.enabled !== false && check.type !== 'ai' && check.type !== 'aiLabel'
}
export type DocumentScope = {
  nodeId: string
  nodeRevision: string
  label: string
  revision: string
}
export type Finding = {
  id: string
  status: CheckStatus
  reason: string
  score?: number
  label?: string
  confidence?: number
}
export type Review = {
  id: string
  sample: string
  run: string
  revision: string
  version: string
  at: number
  author: string
  model?: string
  documentScope?: DocumentScope
  findings: Finding[]
  manual?: { status: 'pass' | 'fail'; reason: string; author: string; at: number }
}
export type ReviewCapacity = {
  limit: number
  used: number
  incoming: number
  evict: number
  manual: number
  ai: number
  documents: number
  voted: number
  votes: number
  revision: string
  groups: {
    run: string
    version: number
    count: number
    manual: number
    ai: number
    documents: number
    voted: number
  }[]
}
function selectedIntent(check: ReplyCheck, s: Sample) {
  const source =
    check.intentSource ??
    (check.type === 'aiLabel' || check.type === 'answer' ? 'preferExpected' : 'observed')
  return source === 'observed'
    ? s.data.intent
    : source === 'expected'
      ? s.data.expectedIntent
      : s.data.expectedIntent || s.data.intent
}
export function applicable(check: ReplyCheck, s: Sample) {
  const target = check.whenIntent?.trim()
  return (
    check.enabled !== false &&
    (!target ||
      !!selectedIntent(check, s)
        ?.normalize('NFKC')
        .split(/[,、→>|;]/)
        .some((x) => x.trim().toLowerCase() === target.normalize('NFKC').toLowerCase()))
  )
}
export function verdict(items: Finding[]): CheckStatus {
  const active = items.filter((x) => x.status !== 'skip')
  return !active.length
    ? 'skip'
    : active.some((x) => x.status === 'fail')
      ? 'fail'
      : active.some((x) => x.status === 'unknown')
        ? 'unknown'
        : 'pass'
}
export function checkReply(checks: ReplyCheck[], sample: Sample): Finding[] {
  const { reply, expectedReply } = sample.data
  return checks.map((c) => {
    const id = c.id
    if (
      c.enabled !== false &&
      (c.type === 'answer' || c.type === 'aiLabel') &&
      !selectedIntent(c, sample)?.trim()
    )
      return { id, status: 'unknown', reason: '缺少判定所需的意图' }
    if (!applicable(c, sample)) return { id, status: 'skip', reason: '不适用' }
    if (!reply?.trim()) return { id, status: 'unknown', reason: '缺少回复' }
    if (c.type === 'aiLabel') return { id, status: 'unknown', reason: '等待 AI 打标' }
    if (c.type === 'ai') return { id, status: 'unknown', reason: '未完成 AI 评分' }
    const norm = (s: string) => (c.sensitive ? s : s.normalize('NFKC').toLowerCase().replace(/\s+/gu, ''))
    const text = norm(reply)
    const decision = (ok: boolean, reason: string): Finding => ({ id, status: ok ? 'pass' : 'fail', reason })
    if (c.type === 'answer') {
      const targets = c.value
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean)
      if (!targets.length) return { id, status: 'unknown', reason: '缺少预期回复' }
      const hits = targets.filter((x) =>
        c.answerMode === 'any' || c.answerMode === 'all' ? text.includes(norm(x)) : text === norm(x),
      )
      if (c.answerMode === 'all') {
        const missing = targets.filter((x) => !hits.includes(x))
        return decision(
          !missing.length,
          missing.length ? '缺少要点 · ' + missing.join(' / ') : '已覆盖全部要点',
        )
      }
      return decision(!!hits.length, hits.length ? '命中 · ' + hits[0] : '未命中意图答案')
    }
    if (c.type === 'reference') {
      if (!expectedReply?.trim()) return { id, status: 'unknown', reason: '缺少预期回复' }
      return decision(
        text === norm(expectedReply),
        text === norm(expectedReply) ? '预期回复一致' : '预期回复不同',
      )
    }
    if (c.type === 'minLength' || c.type === 'maxLength') {
      const len = Array.from(reply.trim()).length
      return decision(
        c.type === 'minLength' ? len >= Number(c.value) : len <= Number(c.value),
        String(len) + (c.type === 'minLength' ? ' / ≥ ' : ' / ≤ ') + c.value,
      )
    }
    const found = c.value
      .split('\n')
      .map((x) => x.trim())
      .find((x) => x && text.includes(norm(x)))
    return decision(c.type === 'includes' ? !!found : !found, found ? '命中 · ' + found : '未命中')
  })
}
const mask = (s?: string) => s?.replace(/[\w.+-]+@[\w.-]+|(?:sk-|Bearer\s+)\S+|\d{4,}/gi, '***')
export function reviewPayload(checks: ReplyCheck[], s: Sample) {
  return {
    criteria: checks.flatMap((c, i) =>
      (c.type === 'ai' || c.type === 'aiLabel') && applicable(c, s)
        ? [
            {
              index: i,
              rubric: c.value,
              ...(c.type === 'aiLabel' ? { intent: c.whenIntent, labels: c.labels } : {}),
            },
          ]
        : [],
    ),
    question: mask(s.data.userText || s.data.transcript || s.data.reference)?.slice(0, 800),
    reference: mask(s.data.expectedReply)?.slice(0, 800),
    reply: mask(s.data.reply),
  }
}
