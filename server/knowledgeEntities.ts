import type { OntologyNode } from '../ontology.ts'
import type { CustomerContext } from '../knowledge.ts'

type Rule = NonNullable<OntologyNode['identifier']>
type Definition = Rule & { name: string }
const codePattern = /(?<![A-Za-z0-9_-])[A-Za-z][A-Za-z0-9_-]{0,31}(?![A-Za-z0-9_-])/g
export type Meaning = {
  query: string
  products: string[]
  entities: NonNullable<CustomerContext['entities']>
  ambiguous: boolean
  privateOrder: boolean
}

// Compiled once per tenant graph revision. A fixed prefix plus digit count
// keeps user-defined regular expressions out of both the index and the hot path.
export function entityResolver(nodes: readonly { name: string; identifier?: string | null }[]) {
  const byLength = new Map<number, Definition[]>()
  for (const { name, identifier } of nodes) {
    if (!identifier) continue
    const rule: Rule = JSON.parse(identifier)
    const length = rule.prefix.length + rule.digits
    const group = byLength.get(length) ?? []
    group.push({ ...rule, name })
    byLength.set(length, group)
  }
  return (raw: string): Meaning => {
    const entities: Meaning['entities'] = []
    const seen = new Set<Definition>()
    const products = new Set<string>()
    let ambiguous = false,
      privateOrder = false
    const query = raw
      .normalize('NFKC')
      .replace(/[\p{Cf}\u034f]/gu, '')
      .replace(codePattern, (value: string, index: number, source: string) => {
        if (!/\d/.test(value)) return value
        const code = value.toUpperCase()
        const rules =
          byLength
            .get(code.length)
            ?.filter((r) => code.startsWith(r.prefix) && /^\d+$/.test(code.slice(r.prefix.length))) ?? []
        const order = /订单(?:编?号)?[：:#\s]*$|order(?:\s*(?:id|no\.?|number))?[:#\s]*$/i.test(
          source.slice(Math.max(0, index - 30), index),
        )
        const model = /(?:型号|机型|产品编号|model)[:#\s]*$/i.test(
          source.slice(Math.max(0, index - 30), index),
        )
        const conflict =
          rules.length > 1 ||
          (!!rules.length && ((order && rules[0].kind === 'product') || (model && rules[0].kind === 'order')))
        for (const rule of rules) {
          if (seen.has(rule)) continue
          seen.add(rule)
          if (entities.length < 16) entities.push({ kind: rule.kind, name: rule.name, ambiguous: conflict })
          else ambiguous = true
        }
        if (conflict) {
          ambiguous = true
          return value
        }
        if (rules[0]?.kind === 'order' || (!rules.length && !model && (order || /^SC\d{6,24}$/.test(code)))) {
          privateOrder = true
          return ' '
        }
        if (model || rules[0]?.kind === 'product' || /^[A-Z]{1,8}[-_]?\d{1,8}(?:[-_][A-Z0-9]+)*$/.test(code))
          products.add(code)
        return value
      })
      .replace(/\s+/g, ' ')
      .trim()
    return { query, products: [...products], entities, ambiguous, privateOrder }
  }
}
export const defaultMeaning = entityResolver([])
export function hasCodes(text: string) {
  return /[a-zＡ-Ｚａ-ｚ]/i.test(text) && /[0-9０-９]/.test(text)
}
export function productApplies(products: readonly string[], source: string) {
  if (!products.length) return true
  const codes = source.toUpperCase().match(codePattern)
  return (
    !!codes &&
    products.every((p) => codes.includes(p)) &&
    codes.every((c) => !/\d/.test(c) || products.includes(c))
  )
}
