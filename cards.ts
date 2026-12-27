import type { Task } from './execution.ts'

export const cardThemes = ['blue', 'green', 'orange', 'purple', 'slate'] as const
export const cardIcons = ['truck', 'package', 'check', 'headset', 'receipt', 'clock', 'pin'] as const
export const cardTypes = [
  'header',
  'text',
  'fields',
  'timeline',
  'divider',
  'actions',
  'progress',
  'copy',
] as const
export type CardTheme = (typeof cardThemes)[number]
export type CardIcon = (typeof cardIcons)[number]
export type CardBlockType = (typeof cardTypes)[number]
export type CardItem = { label: string; value: string; action?: 'copy' | 'send' }
export type CardBlock = {
  id: string
  type: CardBlockType
  title?: string
  value?: string
  subtitle?: string
  icon?: CardIcon
  items?: CardItem[]
}
export type CardSnapshot = { theme: CardTheme; blocks: CardBlock[] }
export type CardDesign = CardSnapshot & { name: string; capabilityId: string }
export type CardTemplate = {
  id: string
  draft: CardDesign
  published?: CardDesign
  updatedAt: number
  publishedAt?: number
  version: number
}

const shipment = {
  carrier: '顺丰速运',
  tracking: 'SF1438270965210',
  location: '杭州转运中心',
  eta: '预计明天送达',
}
const order = { orderId: 'SC20260519', status: '已发货', ...shipment, message: '订单 SC20260519 已发货。' }
const examples: Record<string, Record<string, string>> = {
  'logistics.query': { ...order, status: '运输中', message: '包裹已到达杭州转运中心，预计明天送达。' },
  'order.query': order,
  'order.address': { orderId: 'SC20260518', status: '未发货', message: '订单 SC20260518 的收货地址已更新。' },
  'order.cancel': { orderId: 'SC20260518', status: '已取消', message: '订单 SC20260518 已取消。' },
  'order.refund': { orderId: 'SC20260518', status: '已退款', message: '订单 SC20260518 已退款。' },
  'human.transfer': { message: '已转交人工客服。' },
  'knowledge.query': { message: '耳机保修期为一年。' },
}
// The preview doubles as a public output contract. Never bind the task input,
// full tool response, an arbitrary path or the workspace's configuration.
const generic = {
  ...order,
  text: '查询完成',
  title: '服务进度',
  description: '服务请求已受理',
  amount: '¥ 168.00',
  currency: 'CNY',
  product: '蓝牙耳机',
  quantity: 1,
  refundId: 'RF20260518',
  ticketId: 'CS20260519',
  updatedAt: '今天 10:30',
}
function example(capabilityId: string) {
  return Object.hasOwn(examples, capabilityId) ? examples[capabilityId] : generic
}
export function sampleData(capabilityId: string): Record<string, unknown> {
  return { ...example(capabilityId) }
}
export function fieldsFor(capabilityId: string): string[] {
  return Object.keys(example(capabilityId))
}

const binding = /\{\{\s*([\w]+)\s*\}\}/g

/** Draft saves may be incomplete. Validate content before a design goes live. */
export function cardError(design: CardDesign): string | undefined {
  const allowed = example(design.capabilityId)
  let visible = false
  for (const [i, b] of design.blocks.entries()) {
    const at = '第 ' + (i + 1) + ' 个组件'
    if (b.type !== 'divider') visible = true
    if (b.type === 'header' && !b.title?.trim()) return at + '需要填写标题'
    if (['copy', 'text', 'progress'].includes(b.type) && !b.value?.trim()) return at + '需要填写内容'
    if (['fields', 'timeline', 'actions', 'progress'].includes(b.type) && !b.items?.length)
      return at + '需要至少一个子项'
    for (const item of b.items ?? []) {
      if (!item.label.trim() || !item.value.trim()) return at + '的子项需要填写名称和值'
      if (b.type === 'actions' && !item.action) return at + '需要选择点击操作'
    }
    if (b.type === 'progress' && (b.items?.length ?? 0) < 2) return at + '的进度条至少需要两个阶段'
    for (const s of [b.title, b.value, b.subtitle, ...(b.items ?? []).flatMap((x) => [x.label, x.value])]) {
      if (!s) continue
      for (const [, key] of s.matchAll(binding))
        if (!Object.hasOwn(allowed, key)) return at + '引用了不可用字段 ' + key
      if (/[{}]/.test(s.replace(binding, ''))) return at + '的变量需使用 {{字段名}} 格式'
    }
  }
  if (!visible) return '请添加至少一个可展示内容的组件'
}

/** Resolve once on the server, using the same layout rules as the designer.
 * Empty fields and incomplete progress lines are omitted, never fabricated. */
export function renderCard(design: CardDesign, data: Record<string, unknown>): CardSnapshot {
  const allowed = example(design.capabilityId)
  const bind = (text?: string) => {
    if (!text) return
    let missing = false
    const result = text.replace(binding, (_, key: string) => {
      const value = Object.hasOwn(allowed, key) && Object.hasOwn(data, key) ? data[key] : undefined
      if (
        (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') ||
        !String(value).trim() ||
        /^\s*[{[<]/.test(String(value))
      ) {
        missing = true
        return ''
      }
      return String(value).trim().slice(0, 500)
    })
    if (!missing) return result.trim().slice(0, 500) || undefined
  }
  const blocks: CardBlock[] = []
  for (const b of design.blocks) {
    if (b.type === 'divider') {
      if (blocks.length && blocks.at(-1)?.type !== 'divider') blocks.push({ id: b.id, type: b.type })
      continue
    }
    const title = bind(b.title),
      value = bind(b.value),
      subtitle = bind(b.subtitle)
    if ((b.type === 'header' && !title) || (['text', 'progress', 'copy'].includes(b.type) && !value)) continue
    const block: CardBlock = { id: b.id, type: b.type }
    if (b.icon) block.icon = b.icon
    if (title) block.title = title
    if (value) block.value = value
    if (subtitle) block.subtitle = subtitle
    if (['fields', 'timeline', 'actions', 'progress'].includes(b.type)) {
      const items: CardItem[] = []
      for (const item of b.items ?? []) {
        const label = bind(item.label),
          v = bind(item.value)
        if (!label || !v) continue
        items.push(b.type === 'actions' ? { label, value: v, action: item.action } : { label, value: v })
      }
      if (
        !items.length ||
        (b.type === 'progress' && (items.length < 2 || !items.some((x) => x.value === value)))
      )
        continue
      block.items = items
    }
    blocks.push(block)
  }
  if (blocks.at(-1)?.type === 'divider') blocks.pop()
  return { theme: design.theme, blocks }
}

export function cardForTask(
  state: { cards: CardTemplate[] },
  task: Pick<Task, 'status' | 'capabilityId' | 'result'>,
): CardSnapshot | undefined {
  if (task.status !== 'completed') return
  const design = state.cards.find((t) => t.published?.capabilityId === task.capabilityId)?.published
  if (!design) return
  const result = task.result
  const data =
    typeof result === 'string'
      ? { text: result }
      : Array.isArray(result)
        ? { text: result.find((r) => r?.type === 'text')?.text }
        : result
  if (!data || typeof data !== 'object') return
  // Receipt reads share the order read permission, never its shipment card.
  if (task.capabilityId === 'order.query' && 'inquiryResult' in data) return
  const card = renderCard(design, data as Record<string, unknown>)
  return card.blocks.length ? card : undefined
}

export function defaultCards(now = Date.now()): CardTemplate[] {
  const logistics: CardDesign = {
    name: '物流进度',
    capabilityId: 'logistics.query',
    theme: 'green',
    blocks: [
      { id: 'carrier', type: 'header', icon: 'truck', title: '{{carrier}}', value: '{{status}}' },
      { id: 'tracking', type: 'copy', value: '{{tracking}}' },
      {
        id: 'progress',
        type: 'progress',
        value: '{{status}}',
        items: ['已揽收', '运输中', '派送中', '已签收'].map((label) => ({ label, value: label })),
      },
      { id: 'split', type: 'divider' },
      { id: 'location', type: 'text', icon: 'pin', value: '{{location}} · {{eta}}' },
    ],
  }
  const detail: CardDesign = {
    name: '订单详情',
    capabilityId: 'order.query',
    theme: 'blue',
    blocks: [
      { id: 'title', type: 'header', icon: 'package', title: '订单详情', value: '{{status}}' },
      { id: 'id', type: 'copy', value: '{{orderId}}' },
      {
        id: 'more',
        type: 'fields',
        items: [
          { label: '承运公司', value: '{{carrier}}' },
          { label: '配送时间', value: '{{eta}}' },
        ],
      },
      { id: 'split', type: 'divider' },
      {
        id: 'tools',
        type: 'actions',
        items: [
          { label: '查看物流', action: 'send', value: '查询 {{orderId}} 的物流' },
          { label: '转人工', action: 'send', value: '转人工客服' },
        ],
      },
    ],
  }
  const decisions: CardDesign[] = (['取消订单', '修改地址', '订单退款'] as const).map((name, i) => ({
    name,
    capabilityId: ['order.cancel', 'order.address', 'order.refund'][i],
    theme: 'green',
    blocks: [
      { id: 'title', type: 'header', title: name, icon: 'check', value: '已完成' },
      {
        id: 'fields',
        type: 'fields',
        items: [
          { label: '订单号', value: '{{orderId}}' },
          { label: '订单状态', value: '{{status}}' },
        ],
      },
    ],
  }))
  return [logistics, detail, ...decisions].map((draft) => ({
    id: draft.capabilityId,
    draft,
    published: structuredClone(draft),
    updatedAt: now,
    publishedAt: now,
    version: 1,
  }))
}
