import type { Intent } from '../routing.ts'

export type Step = { id: string; approval: boolean; waitMs: number }
export type Plan = {
  intent: Intent
  inputText?: string
  steps: string[]
  calls: Step[]
  waitMs: number
  reply?: string
  model?: string
  handoff?: string
  nodeIds?: string[]
}

// Batch checks, simulations and live turns must agree on whether a model
// may run. A tool result always owns the response for its own intent.
export function turnModelPlan(
  plans: Plan[],
  text: string,
  hasChat: boolean,
  controlled = plans.some(
    (p) =>
      p.calls.length ||
      p.handoff !== undefined ||
      p.intent.status === 'blocked' ||
      p.intent.status === 'missing' ||
      (p.reply && p.model === undefined) ||
      p.intent.topic?.action === 'boundary' ||
      p.intent.topic?.action === 'redirect',
  ),
) {
  const explicit = plans.filter(
    (p) =>
      p.model !== undefined && p.intent.status === 'matched' && !p.calls.length && p.handoff === undefined,
  )
  const node = explicit[0] ?? (!controlled && hasChat ? plans[0] : undefined)
  if (!node) return
  if (!controlled) return { node }

  // Only the planner's independent knowledge clause is safe to send alongside
  // a business operation. Topic-scoped siblings may share the same input.
  const input = node.inputText?.trim()
  if (
    explicit.length === 1 &&
    node.intent.type === 'knowledge.query' &&
    input &&
    input !== text.trim() &&
    !plans.some(
      (p) =>
        p !== node &&
        (p.handoff !== undefined ||
          p.calls.some((c) => c.id === 'human.transfer') ||
          p.intent.status === 'blocked' ||
          p.inputText?.trim() === input ||
          Object.values(p.intent.entities).some((value) => value && input.includes(value))),
    )
  )
    return { node, input }
  return { node, error: '无法隔离本次请求的模型输入，请分开提问。' }
}
