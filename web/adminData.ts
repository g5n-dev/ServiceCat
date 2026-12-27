import { estimate, modelUsage } from '../usage.ts'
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
