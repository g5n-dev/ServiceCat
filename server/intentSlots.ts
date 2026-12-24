import type { Capability, Intent } from '../shared.ts'
import { lookupQuery } from '../sqlLookup.ts'

// Only ask for fields the dialogue recognizer can actually collect.
// Unknown placeholders and malformed templates belong to tool validation.
export function missingSlot(cap: Capability, intent: Intent) {
  if (intent.entities.orderId && intent.entities.address) return
  const required = new Set<string>()
  function scan(text: string) {
    for (const match of text.matchAll(/\{\{\s*(orderId|address)\s*\}\}/g)) required.add(match[1])
  }
  if (cap.kind === 'builtin') {
    if (/^(order|logistics)\./.test(cap.id)) required.add('orderId')
    if (cap.id === 'order.address') required.add('address')
  } else {
    try {
      if (cap.url) scan(cap.url)
      if (cap.body?.trim()) {
        JSON.parse(cap.body, (_key, value) => {
          if (typeof value === 'string') scan(value)
          return value
        })
      } else if (cap.kind === 'sql') {
        for (const name of lookupQuery(cap.query).params) required.add(name)
      }
    } catch {
      return
    }
  }
  if (required.has('orderId') && !intent.entities.orderId) return 'orderId'
  if (required.has('address') && !intent.entities.address) return 'address'
}
