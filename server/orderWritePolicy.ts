import type { Intent, State } from '../shared.ts'

// The built-in order book has three distinct mutations. A fixed flow node
// can add reads, but cannot grant a different mutation than the intent.
// A custom business alias must explicitly bind the mutation on its rule.
const writes = new Set(['order.cancel', 'order.refund', 'order.address'])
export const isOrderWrite = (id?: string) => !!id && writes.has(id)

const reserved = new Set([
  ...writes,
  'order.query',
  'logistics.query',
  'knowledge.query',
  'human.transfer',
  'unknown',
])

export function orderWriteError(state: State, intent: Intent, capabilityId: string) {
  if (!writes.has(capabilityId) || intent.type === capabilityId) return
  if (
    !reserved.has(intent.type) &&
    state.rules.some(
      (rule) =>
        rule.enabled &&
        rule.id === intent.ruleId &&
        rule.type === intent.type &&
        rule.capabilityId === capabilityId,
    )
  )
    return
  return '订单操作与识别意图不一致，已阻止执行。'
}

// A provider may name the operation without an enabled built-in rule.
// Planning, negative clauses and connector receipts share this vocabulary.
export function namedOrderOperation(
  value: unknown,
): NonNullable<import('../shared.ts').Task['orderOperation']> | undefined {
  if (typeof value !== 'string') return
  if (/(?:^|[.\s_-])(?:refund|refunded|退款|已退款)$/i.test(value)) return 'order.refund'
  if (/(?:^|[.\s_-])(?:cancel|cancell?ed|cancellation|撤单|取消订单|已取消)$/i.test(value))
    return 'order.cancel'
  if (/(?:^|[.\s_-])(?:(?:update|change)[_ -]?)?(?:address|改址|修改地址|地址已更新)$/i.test(value))
    return 'order.address'
}
