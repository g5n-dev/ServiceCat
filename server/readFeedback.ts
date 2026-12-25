import type { BadCase } from '../badcases.ts'
import type { State, Agent, Policy } from '../shared.ts'

export const readConfidence = 0.65
export function readableRule(state: State, agent: Agent, type: string, policy: Policy) {
  if (
    !agent.enabled ||
    agent.topic?.enabled ||
    agent.flowId ||
    !['order.query', 'logistics.query', 'knowledge.query'].includes(type) ||
    !agent.capabilityIds.includes(type) ||
    !state.capabilities.some((c) => c.id === type && c.enabled && c.kind === 'builtin' && c.risk === 'low') ||
    policy.approval === 'all' ||
    policy.minConfidence > readConfidence
  )
    return
  return state.rules.find(
    (r) => r.type === type && r.capabilityId === type && r.enabled && r.risk === 'low' && !r.parentId,
  )
}

type Evidence = { expected: string; count: number; distinct: boolean; first: string }
const indexes = new WeakMap<BadCase[], Map<string, Evidence>>()

// Generalise only the explicit read key. Preserve negation, verbs and qualifiers.
// A completed review never promotes a write or exports its text to a model.
function pattern(text: string, agentId: string) {
  if (text.length > 200) return
  const input = text.normalize('NFKC').trim().toLowerCase()
  const ids = input.match(/(?<![a-z0-9])[a-z]{1,8}[-_]?\d{3,24}(?![a-z0-9])/g)
  if (ids?.length !== 1) return
  const shape = input
    .replace(ids[0], '#')
    .replace(/\s+/g, ' ')
    .replace(/[?？。!]+$/, '')
  if (shape.replace(/[\s#]/g, '').length < 3 || /\d/.test(shape)) return
  return { key: JSON.stringify([agentId, shape]), id: ids[0] }
}

export function reviewedRead(cases: BadCase[] | undefined, agentId: string, text: string) {
  if (!cases?.length) return
  const query = pattern(text, agentId)
  if (!query) return
  // Editing, reopening or deleting a case replaces the array in badCaseRoutes.
  let index = indexes.get(cases)
  if (!index) {
    index = new Map()
    for (const c of cases) {
      if (c.status !== 'closed' || c.cause !== 'intent' || c.autoReasons?.length || c.passed === false)
        continue
      const p = pattern(c.text, c.agentId)
      if (!p) continue
      const sample = index.get(p.key)
      if (!sample) index.set(p.key, { expected: c.expected, count: 1, distinct: false, first: p.id })
      else {
        if (sample.expected !== c.expected) sample.expected = ''
        sample.count++
        if (sample.first !== p.id) sample.distinct = true
      }
    }
    indexes.set(cases, index)
  }
  const match = index.get(query.key)
  if (match?.distinct && ['order.query', 'logistics.query'].includes(match.expected))
    return { type: match.expected, count: match.count, orderId: query.id.toUpperCase() }
}
