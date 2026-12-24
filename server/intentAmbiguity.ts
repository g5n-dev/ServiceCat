import type { Intent, IntentRule } from '../routing.ts'
import { matchesTerm } from '../intentTerms.ts'

type Hit = { rule: IntentRule; score: number }
type Reason = NonNullable<Intent['disambiguation']>['reason']

// Priority orders requested actions. A shared trigger alone is not evidence
// that the customer requested every action bound to it. Allow a more specific,
// unique trigger to resolve the overlap without activating the broad sibling.
export function distinguish(hits: Hit[], lower: string) {
  if (hits.length < 2) return { hits }
  const owners = new Map<string, Set<string>>()
  const terms = new Map<Hit, string[]>()
  for (const hit of hits) {
    const words = hit.rule.keywords
      .map((word) => word.trim().toLowerCase())
      .filter((word) => matchesTerm(lower, word))
    terms.set(hit, words)
    for (const word of words) {
      if (!owners.has(word)) owners.set(word, new Set())
      owners.get(word)!.add(hit.rule.type)
    }
  }
  const explicit = new Set(
    hits
      .filter((hit) => terms.get(hit)!.some((word) => owners.get(word)!.size === 1))
      .map((hit) => hit.rule.type),
  )
  const collision = new Set<string>()
  for (const group of owners.values()) {
    if (group.size > 1 && ![...group].some((type) => explicit.has(type)))
      for (const type of group) collision.add(type)
  }
  return {
    hits: hits.filter((hit) => explicit.has(hit.rule.type) || collision.has(hit.rule.type)),
    collision,
  }
}

export const alternatives = /还是|或者|或是|或|\bor\b/i

export function ambiguousAddress(text: string, addressReply: boolean) {
  // Check alternatives in the destination itself. A separate, unrelated
  // clause using “还是” must not invalidate a concrete destination.
  if (addressReply && alternatives.test(text)) return true
  const destinations = text
    .replace(/[,，]\s*(?=还是|或|\bor\b)/gi, '')
    .split(/[,，。;；!?！？]/)
    .filter((part) => /(?:地址(?:改|换|修改|是|为|到|[:：])|(?:改|换|寄|送)(?:成|到|为))/.test(part))
  return destinations.length > 1 || destinations.some((part) => alternatives.test(part))
}

export function clarify(intents: Intent[], reason: Reason, message: string) {
  const candidates = [...new Set(intents.map((i) => i.type))].slice(0, 8)
  for (const intent of intents) {
    intent.status = 'missing'
    intent.reason = message
    intent.disambiguation = { reason, candidates }
    if (reason !== 'slots') intent.competing = true
  }
}
