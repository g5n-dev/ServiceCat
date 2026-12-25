import { needsApproval } from '../capabilityRules.ts'
import type { Plan } from './intentPlan.ts'
import type { Session } from '../conversation.ts'
import { z } from 'zod'
import type { SessionBrief } from '../sessionBrief.ts'
import type { Intent, Policy } from '../routing.ts'
import type { State } from '../shared.ts'

export const briefSchema = z.strictObject({
  note: z.string().trim().min(1).max(300).optional(),
  orderId: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{2,36}$/)
    .toUpperCase()
    .optional(),
  intents: z
    .array(z.string().regex(/^[\w.:-]{1,128}$/))
    .min(1)
    .max(32)
    .refine((x) => x.length === new Set(x).size)
    .transform((x) => x.sort())
    .optional(),
  reviewAll: z.boolean().optional(),
  disablePrefetch: z.boolean().optional(),
  minConfidence: z.number().min(0).max(1).optional(),
})
export function checkBrief(state: State, brief?: SessionBrief) {
  if (brief?.intents?.some((type) => !state.rules.some((r) => r.enabled && r.type === type)))
    throw Error('会话限定的意图未启用')
}
export function tighten(policy: Policy, brief?: SessionBrief): Policy {
  if (!brief) return policy
  return {
    ...policy,
    minConfidence: Math.max(policy.minConfidence, brief.minConfidence ?? 0),
    approval: brief.reviewAll ? 'all' : policy.approval,
    allowPredict: policy.allowPredict && !brief.disablePrefetch,
  }
}
// A request to speak to a person may leave the limited set of business
// intents. The exception does not cover tools remapped onto the same label.
export function inScope(brief: SessionBrief | undefined, intent: Intent, capabilityId?: string) {
  if (!brief?.intents || brief.intents.includes(intent.type)) return true
  return intent.type === 'human.transfer' && capabilityId === 'human.transfer'
}

// Recompile to recheck flow conditions without modifying the user's words.
// The brief can only supply a missing read key, never create an intent.
export function openingRead(
  state: State,
  session: Session | undefined,
  intent: Intent,
  text: string,
  compile: (read: Intent) => Plan,
) {
  const brief = session?.brief
  if (
    brief?.orderId &&
    intent.status === 'missing' &&
    intent.missingSlot === 'orderId' &&
    ['order.query', 'logistics.query'].includes(intent.type) &&
    !/另外|其他|另.*单|今天|前天|上周|换一/.test(text) &&
    !session?.intents.some(
      (i) =>
        i.status !== 'provisional' &&
        (i.contextClosed ||
          (i.entities.orderId && !i.briefOrder && !(i.status === 'cancelled' && !i.messageId))),
    )
  ) {
    const read: Intent = {
      ...intent,
      status: 'recognized',
      briefOrder: true,
      entities: { ...intent.entities, orderId: brief.orderId },
    }
    delete read.missingSlot
    const resolved = compile(read)
    if (
      read.status === 'matched' &&
      read.risk === 'low' &&
      resolved.calls.length &&
      !resolved.reply &&
      resolved.handoff === undefined &&
      resolved.model === undefined &&
      resolved.calls.every((step) => {
        const cap = state.capabilities.find((c) => c.id === step.id)
        return (
          cap &&
          !needsApproval(cap) &&
          (cap.kind !== 'builtin' || ['order.query', 'logistics.query'].includes(cap.id))
        )
      })
    ) {
      resolved.steps.unshift('采用会话背景中的订单号')
      return resolved
    }
  }
}
