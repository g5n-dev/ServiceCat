import { estimate, modelUsage, tokenCounts } from '../usage.ts'
import type { EventRecord, Intent, Session, State } from '../shared'

export type Source = 'all' | 'production' | 'demo' | 'sandbox'
export const buckets = [
  'completed',
  'active',
  'failed',
  'missed',
  'interrupted',
  'partial',
  'uncertain',
] as const
// A restricted session can carry the public sandbox flag without simulation details.
export function matchesSource(session: Session, source: Source) {
  const sandbox = !!(session.sandbox || session.simulation?.sandbox)
  if (source === 'production') return !session.demo && !sandbox
  if (source === 'demo') return !!session.demo
  if (source === 'sandbox') return sandbox
  return true
}
export type Bucket = (typeof buckets)[number]
export function bucketFor(intent: Intent): Bucket | null {
  if (['cancelled', 'provisional'].includes(intent.status)) return null
  if (intent.status === 'uncertain' || intent.status === 'partial') return intent.status
  if (intent.status === 'interrupted') return 'interrupted'
  if (intent.status === 'completed') return 'completed'
  if (intent.status === 'failed') return 'failed'
  if (['matched', 'executing', 'waiting_approval'].includes(intent.status)) return 'active'
  return 'missed'
}
export function reasonFor(intent: Intent) {
  if (intent.status === 'missing') return '缺少业务参数'
  if (intent.status === 'unknown') return '未识别意图'
  if (intent.status === 'failed') return '执行失败'
  if (intent.status === 'blocked') {
    if (/置信|阈值/.test(intent.reason || '')) return '低于置信阈值'
    if (/授权|未启用/.test(intent.reason || '')) return '权限或策略限制'
    if (/能力/.test(intent.reason || '')) return '缺少能力映射'
    return '流程配置限制'
  }
  return '未完成匹配'
}
export function question(session: Session, intent: Intent) {
  return (
    (
      session.messages.find((m) => m.id === intent.messageId) ||
      session.messages.findLast((m) => m.role === 'user' && m.createdAt <= intent.createdAt) ||
      (session.demo ? session.messages.find((m) => m.role === 'user') : undefined)
    )?.text || ''
  )
}

export function intentRows(sessions: Session[], cutoff: number) {
  return sessions
    .flatMap((session) =>
      session.intents.flatMap((intent) => {
        const bucket = bucketFor(intent)
        return bucket && intent.createdAt >= cutoff ? [{ session, intent, bucket }] : []
      }),
    )
    .sort((a, b) => b.intent.createdAt - a.intent.createdAt)
}

export function grouped<T>(items: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const name = key(item)
    const group = groups.get(name)
    if (group) group.push(item)
    else groups.set(name, [item])
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length)
}

export function costs(events: EventRecord[], prices: Pick<State['settings'], 'inputPrice' | 'outputPrice'>) {
  return estimate(events.filter((e) => e.type === 'model.completed').map(modelUsage), prices)
}

export const share = (n: number, base: number) =>
  base ? ((100 * n) / base).toFixed(1).replace(/\.0$/, '') + '%' : '暂无'
export const count = (value: number) => value.toLocaleString('zh-CN')
export function tokenLabel(events: EventRecord[]) {
  let known = 0
  let partial = false
  let measured = false
  let estimated = false
  for (const event of events) {
    const { input, output, total, estimated: fields } = tokenCounts(event)
    estimated ||= !!fields?.includes('total')
    known += total ?? (input ?? 0) + (output ?? 0)
    partial ||= total === null
    measured ||= total !== null || input !== null || output !== null
  }
  if (!measured && events.length) return '—'
  return (estimated ? '≈ ' : partial ? '≥ ' : '') + count(known)
}
