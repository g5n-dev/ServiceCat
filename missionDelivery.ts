export const deliveryEvents = ['assigned', 'reassigned', 'reminder', 'disputed', 'completed'] as const
export type DeliveryEvent = (typeof deliveryEvents)[number]
export type DeliveryRule = {
  id: string
  name: string
  provider: 'feishu' | 'wecom'
  enabled: boolean
  origin: string
  events: DeliveryEvent[]
  reviewerIds: string[]
  reminderMinutes: number
  note: string
  signed: boolean
}
export type DeliveryDraft = Omit<DeliveryRule, 'id' | 'signed'> & {
  id?: string
  webhook?: string
  secret?: string
}
export type DeliveryLog = {
  id: string
  ruleId: string
  missionId: string
  event: DeliveryEvent | 'test'
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled'
  attempts: number
  dueAt: number
  error?: string
}
export type DeliveryState = { version: number; rules: DeliveryRule[]; logs: DeliveryLog[] }

export function newDeliveryDraft(origin: string): DeliveryDraft {
  return {
    name: '',
    origin,
    provider: 'feishu',
    enabled: false,
    events: ['assigned', 'reassigned'],
    reviewerIds: [],
    reminderMinutes: 60,
    note: '',
  }
}
