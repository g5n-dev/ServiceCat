/**
 * ServiceCat bridge: project a τ²-bench trajectory onto the ServiceCat
 * conversation / intent / task vocabulary.
 *
 * The τ-bench half-duplex trajectory alternates user messages, assistant
 * messages (optionally with tool calls), and tool result messages. This
 * projection maps those onto ServiceCat records:
 *
 * | τ²-bench element            | ServiceCat record                                         |
 * |----------------------------|-----------------------------------------------------------|
 * | User / assistant message    | `Session.messages` (`role`, `text`, `createdAt`)          |
 * | Assistant tool call        | `Intent` (`type` = tool name, `entities` = arguments)     |
 * | Tool result message        | `Task` (`status`, `result`, capability mapped from kind)  |
 * | Trial reward / termination | `Decision` (`action` = complete/fail)                      |
 *
 * This is a read-only projection for diagnostics and regression generation.
 * It does not mutate the production ServiceCat store.
 */

import type { LineageRecord } from './lineage.ts'

export type BridgeCapability = 'read' | 'write' | 'verify' | 'transfer'

const WRITE_TOOLS = new Set(['create_task', 'update_task_status', 'dismiss_notification'])
const ASSERTION_TOOLS = new Set([
  'assert_number_of_tasks',
  'assert_task_status',
  'assert_notification_status',
])
const TRANSFER_TOOLS = new Set(['transfer_to_human_agents'])

export function capabilityForTool(toolName: string): BridgeCapability {
  if (TRANSFER_TOOLS.has(toolName)) return 'transfer'
  if (ASSERTION_TOOLS.has(toolName)) return 'verify'
  if (WRITE_TOOLS.has(toolName)) return 'write'
  return 'read'
}

export interface BridgeMessage {
  role: 'user' | 'assistant' | 'tool' | 'system'
  text: string
  toolCalls: { name: string; arguments: Record<string, unknown>; requestor: string }[]
}

export interface BridgeIntent {
  id: string
  type: string
  capability: BridgeCapability
  entities: Record<string, unknown>
  status: 'executed' | 'not_executed' | 'pending'
}

export interface BridgeTask {
  id: string
  intentId: string
  capability: BridgeCapability
  status: string
  result: unknown
}

export interface BridgeDecision {
  action: 'complete' | 'fail' | 'uncertain'
  reward: number
  reason: string
}

export interface BridgeSession {
  id: string
  taskId: string
  trial: number | null
  channel: 'chat'
  status: 'active' | 'ended'
  messages: BridgeMessage[]
  intents: BridgeIntent[]
  tasks: BridgeTask[]
  decision: BridgeDecision
}

export function projectToServiceCat(record: LineageRecord): BridgeSession {
  const messages: BridgeMessage[] = []
  const intents: BridgeIntent[] = []
  const tasks: BridgeTask[] = []
  let seq = 0

  for (const m of record.messages) {
    const toolCalls = (m.tool_calls ?? []).map((c) => ({
      name: c.name,
      arguments: c.arguments,
      requestor: c.requestor,
    }))
    messages.push({
      role: m.role === 'tool' ? 'tool' : m.role,
      text: m.content ?? '',
      toolCalls,
    })
    for (const call of m.tool_calls ?? []) {
      const intentId = `intent_${seq++}`
      const capability = capabilityForTool(call.name)
      intents.push({
        id: intentId,
        type: call.name,
        capability,
        entities: call.arguments,
        status: 'pending',
      })
      tasks.push({
        id: `task_${seq}`,
        intentId,
        capability,
        status: 'pending',
        result: null,
      })
    }
  }

  const reward = record.reward_info?.reward ?? 0
  const passed = reward >= 1
  const decision: BridgeDecision = {
    action: passed ? 'complete' : reward > 0 ? 'uncertain' : 'fail',
    reward,
    reason: record.termination_reason,
  }

  return {
    // Projection-local key only; this is NOT a live ServiceCat session id.
    // The real closed loop reads session/message ids from servicecat.ts.
    id: `projection-${record.id}`,
    taskId: record.task_id,
    trial: record.trial,
    channel: 'chat',
    status: 'ended',
    messages,
    intents,
    tasks,
    decision,
  }
}
