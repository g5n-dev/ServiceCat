import { nativeVoice } from '../sim.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Intent, Session, State, Task } from '../shared.ts'
import type { Order } from '../execution.ts'
import { dialogueAct, orderNumbers, planTurn, withdrawalScope } from './intent.ts'
import { committedIntent, superseded } from './intentOrder.ts'
import { closeRequest, restoreContext, withdrawContext } from './turnContext.ts'
import { switchesTopic } from './topic.ts'
import { briefSchema, checkBrief } from './brief.ts'
import { sandboxSchema } from './sandbox.ts'

// Only explicit overrides need a second copy. Keep their initial values
// independent of mutable sandbox orders for a nested fork after a write.
type Branch = Session & { sandboxSeeds?: Order[] }

const overrides = z.strictObject({
  id: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{2,36}$/)
    .toUpperCase(),
  address: z.string().trim().max(150),
  status: z.enum(['未发货', '已发货', '已退款', '已取消']),
})

const request = z.strictObject({
  brief: briefSchema.optional(),
  messageId: z.string().trim().min(1).max(128),
  context: z.string().trim().max(2000).optional(),
  sandbox: sandboxSchema.optional(),
  orders: z
    .array(overrides)
    .max(32)
    .default([])
    .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length),
})

// Never run a task to reconstruct an earlier order. Prefer the observed
// built-in response at the cut to today's potentially changed order.
function orderView(
  state: State,
  source: Branch,
  kept: Set<string>,
  before: number,
  edits: Order[],
  tasks: Iterable<Task>,
) {
  const base = source.simulation?.sandbox ? (source.sandboxOrders ?? state.orders) : state.orders
  const rows = new Map((base ?? []).map(({ id, status, address }) => [id, { id, status, address }]))
  const seeds = new Map(source.sandboxSeeds?.map((row) => [row.id, row]))
  const observed = new Map<string, number>()
  const later = new Set<string>()
  const local = new Set(
    state.capabilities
      .filter((c) => c.kind === 'builtin' && /^(order|logistics)\./.test(c.id))
      .map((c) => c.id),
  )
  for (const task of tasks) {
    if (
      task.sessionId !== source.id ||
      task.status !== 'completed' ||
      !local.has(task.capabilityId) ||
      task.receipt
    )
      continue
    const id = task.input.orderId
    if (typeof id !== 'string') continue
    if (!kept.has(task.intentId) || task.updatedAt > before) {
      if (!task.capabilityId.endsWith('.query')) later.add(id)
      continue
    }
    if ((observed.get(id) ?? -1) >= task.updatedAt) continue
    const result = task.result as (Partial<Order> & { orderId?: string }) | undefined
    if (result?.orderId !== id || !result.status) continue
    observed.set(id, task.updatedAt)
    rows.set(id, {
      id,
      status: result.status === '运输中' ? '已发货' : result.status,
      address: result.address ?? rows.get(id)?.address ?? '',
    })
  }
  // A branch may have changed an injected order without ever reading it.
  // Restore the initial value for an earlier cut. With no such evidence
  // omit the row, since reversing a write from its result would be a guess.
  for (const id of later) {
    if (observed.has(id)) continue
    const seed = seeds.get(id)
    if (seed) rows.set(id, { ...seed })
    else rows.delete(id)
  }
  for (const edit of edits) {
    rows.set(edit.id, edit)
    seeds.set(edit.id, edit)
  }
  const sandboxOrders = [...rows.values()]
  const sandboxSeeds = sandboxOrders.filter((row) => seeds.has(row.id)).map((row) => ({ ...row }))
  return { sandboxOrders, ...(sandboxSeeds.length && { sandboxSeeds }) }
}

function contextIntent(i: Intent, id: string, messageId: string): Intent {
  // A later clarification or stop may already have cancelled an earlier
  // missing slot. Reconstruct closure boundaries from the retained prefix.
  const missing =
    i.status === 'missing' ||
    (i.status === 'cancelled' && (i.wasMissing || i.missingSlot || i.competing === true))
  return {
    id,
    messageId,
    type: i.type,
    revision: i.revision,
    status: missing
      ? 'missing'
      : ['matched', 'waiting_approval', 'executing', 'provisional'].includes(i.status)
        ? 'context'
        : i.status,
    createdAt: i.createdAt,
    confidence: i.confidence,
    entities: { ...i.entities },
    risk: i.risk,
    capabilityId: i.capabilityId,
    ruleId: i.ruleId,
    ...(i.inquiryFor && { inquiryFor: i.inquiryFor }),
    priority: i.priority,
    rank: i.rank,
    ...(i.disambiguation && { disambiguation: structuredClone(i.disambiguation) }),
    ...(i.topic && { topic: structuredClone(i.topic) }),
    ...(i.briefOrder && { briefOrder: true }),
    ...(i.orderIdConfirmed === true && { orderIdConfirmed: true }),
    ...(missing && { missingSlot: i.missingSlot, reason: i.reason, competing: i.competing === true }),
  }
}

// This constructor deliberately has no store, transport, task or model handle.
// Persist the complete new session once through the normal session transaction.
export function forkSession(state: State, source: Branch, body: unknown, tasks: Iterable<Task>): Session {
  const { messageId, context, brief, orders, sandbox: override } = request.parse(body)
  checkBrief(state, brief)
  const at = source.messages.findIndex((m) => m.id === messageId && m.role === 'user')
  if (at < 0) throw Error('请选择本会话的用户轮次')
  if (source.pendingReply?.turnId === messageId) throw Error('本轮尚未结束，请稍后再试')
  const agent = state.agents.find((a) => a.id === source.agentId && a.enabled)
  if (!agent) throw Error('原会话智能体未启用')
  const next = source.messages.findIndex((m, i) => i > at && m.role === 'user')
  const end = next === -1 ? source.messages.length : next
  const now = Date.now()
  const sandbox =
    override ?? (source.simulation?.sandbox ? sandboxSchema.parse(source.simulation.sandbox) : { tools: {} })
  const branch: Session = {
    id: 'SC-' + randomUUID().toUpperCase(),
    agentId: agent.id,
    brief: structuredClone(brief ?? source.brief),
    name: ('调试 · ' + source.name).slice(0, 60),
    channel: 'chat',
    status: 'active',
    createdAt: now,
    updatedAt: now,
    messages: [],
    intents: [],
    fork: { sessionId: source.id, messageId, ...(context && { context }) },
    simulation: { delayMs: 0, fail: false, sandbox },
  }
  const byMessage = new Map<string, Intent[]>()
  const lastUser = source.demo ? source.messages.findLast((m) => m.role === 'user')?.id : undefined
  for (const intent of source.intents) {
    const owner = intent.messageId ?? lastUser
    if (!owner || !committedIntent(intent)) continue
    const group = byMessage.get(owner) ?? []
    group.push(intent)
    byMessage.set(owner, group)
  }
  const messages = new Map<string, string>()
  const intents = new Map<string, Intent>()
  let active: string | undefined
  for (let n = 0; n < end; n++) {
    const m = source.messages[n]
    if (m.streaming || (m.role === 'system' && !m.injected)) continue
    const id = randomUUID()
    if (m.role === 'user') active = id
    const turnId = m.turnId ? messages.get(m.turnId) : active
    messages.set(m.id, id)
    const change =
      m.role !== 'user'
        ? undefined
        : m.intentChange
          ? restoreContext(branch, m.intentChange, intents)
          : { policyVersion: 'legacy' }
    branch.messages.push({
      ...(change && { intentChange: change }),
      id,
      role: m.role,
      inherited: true,
      ...(m.guided && { guided: true }),
      ...(m.caseInfo?.recognition && { caseInfo: { recognition: { ...m.caseInfo.recognition } } }),
      text: m.text,
      createdAt: m.createdAt,
      turnId: m.role === 'user' ? id : m.injected ? undefined : turnId,
      ...(m.injected && { injected: true }),
    })
    if (m.role !== 'user' && !m.injected) continue
    // Legacy data predates closure records. Never reclassify a recorded
    // turn, even when the original policy produced no transition.
    const route = m.caseInfo?.voiceRouting
    if (change && !m.intentChange && !nativeVoice(route) && route?.reason !== 'human') {
      const act = dialogueAct(m.text, state.interruption)
      const switching = agent.topic?.enabled && switchesTopic(m.text)
      const scope = withdrawalScope(branch, m.text, act, !!switching)
      if (scope) withdrawContext(branch, change, scope.scoped, !!switching || act === 'stop')
    }
    // Fixture sessions predate turn IDs. Only fill missing fixture context
    // with the local parser. A real transcript is never reclassified.
    const rows =
      byMessage.get(m.id) ??
      (source.demo ? planTurn(state, agent.id, m.text, branch).map((p) => p.intent) : [])
    for (const original of rows) {
      const copy = contextIntent(original, randomUUID(), id)
      const resumed = original.resumesId && intents.get(original.resumesId)
      if (resumed) {
        copy.resumesId = resumed.id
        if (change && !m.intentChange)
          for (const prior of superseded(branch, resumed, copy)) closeRequest(change, prior)
      }
      if (original.parentIntentId) copy.parentIntentId = intents.get(original.parentIntentId)?.id
      if (original.interruptedId) copy.interruptedId = intents.get(original.interruptedId)?.id
      intents.set(original.id, copy)
      branch.intents.push(copy)
    }
  }
  Object.assign(
    branch,
    orderView(state, source, new Set(intents.keys()), source.messages[end]?.createdAt ?? now, orders, tasks),
  )
  if (context) {
    const id = randomUUID()
    branch.messages.push({ id, role: 'system', text: context, injected: true, createdAt: now })
    const candidates = orderNumbers(context)
    // Context may select a single order but never propose a write or give
    // approvals. Free-form notes remain visible even without recognized slots.
    if (candidates.length === 1)
      branch.intents.push({
        id: randomUUID(),
        messageId: id,
        type: 'context',
        status: 'context',
        confidence: 1,
        revision: 1,
        entities: { orderId: candidates[0] },
        orderIdConfirmed: true,
        risk: 'low',
        createdAt: now,
      })
  }
  return branch
}
