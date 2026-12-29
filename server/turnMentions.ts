import { matchesTerm } from '../intentTerms.ts'
import type { Intent, IntentRule } from '../routing.ts'

// A literal in the submitted utterance is an aid for reading a multi-intent
// plan. It is not evidence of authorization or an instruction to reorder
// work. Save offsets only, once, against the rules in use for this turn.
type Range = [number, number]
function unique(text: string, word: string): Range | undefined {
  if (word.length < 2) return
  const start = text.indexOf(word)
  if (start < 0 || text.indexOf(word, start + 1) >= 0) return
  const end = start + word.length
  const wordChar = (c?: string) => !!c && /[a-z0-9_]/.test(c)
  if (
    (wordChar(text[start - 1]) && wordChar(text[start])) ||
    (wordChar(text[end]) && wordChar(text[end - 1]))
  )
    return
  return [start, end]
}

function termRange(text: string, terms: string[]) {
  let range: Range | undefined
  for (const term of terms) {
    const key = term.trim().toLowerCase()
    if (key.length < 2 || !matchesTerm(text, key)) continue
    const candidate = unique(text, key)
    if (!candidate) return
    if (!range) range = candidate
    else if (candidate[0] <= range[0] && candidate[1] >= range[1]) range = candidate
    else if (candidate[0] < range[0] || candidate[1] > range[1]) return
  }
  return range
}

export function turnMentions(text: string, intents: Intent[], rules: IntentRule[]) {
  const result = new Map<string, Range>()
  const lower = text.toLowerCase()
  if (lower.length !== text.length || intents.length < 2) return result
  const byId = new Map(rules.map((r) => [r.id, r]))
  const candidates = new Map<string, Range>()
  for (const i of intents) {
    const id = i.entities.orderId?.toLowerCase()
    const order =
      id && intents.every((j) => j === i || j.entities.orderId?.toLowerCase() !== id)
        ? unique(lower, id)
        : undefined
    const words = i.ruleId && byId.get(i.ruleId)?.keywords
    const range = order || (words && termRange(lower, words))
    if (range) candidates.set(i.id, range)
  }
  for (const [actor, [start, end]] of candidates) {
    let shared = false
    for (const [other, [a, b]] of candidates)
      if (other !== actor && a < end && b > start) {
        shared = true
        break
      }
    if (!shared) result.set(actor, [start, end])
  }
  return result
}
