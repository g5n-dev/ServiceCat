/**
 * Schema validation and normalization for loaded τ²-bench task JSON.
 *
 * Mirrors the defaults applied by the upstream Pydantic models. Unknown
 * extra fields are retained where present but are not required; a missing
 * required field raises a `SchemaError` so malformed data is attributed
 * explicitly rather than silently scored.
 */

import {
  RewardType,
  type Action,
  type EnvAssertion,
  type EnvFunctionCall,
  type EvaluationCriteria,
  type InitialState,
  type Message,
  type Task,
  type ToolCall,
  type UserInstructions,
} from './protocol.ts'

export type { Task }

export class SchemaError extends Error {
  readonly path: string
  constructor(message: string, path: string) {
    super(message)
    this.name = 'SchemaError'
    this.path = path
  }
}

function str(value: unknown, path: string): string {
  if (typeof value === 'string') return value
  throw new SchemaError(`expected string, got ${typeof value}`, path)
}

function optStr(value: unknown, path: string): string | null {
  return value == null ? null : str(value, path)
}

function obj(value: unknown, path: string): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  throw new SchemaError(`expected object, got ${Array.isArray(value) ? 'array' : typeof value}`, path)
}

function normalizeArguments(value: unknown, path: string): Record<string, unknown> {
  return obj(value ?? {}, path)
}

const REWARD_VALUES = new Set(Object.values(RewardType))

function normalizeRewardBasis(raw: unknown): RewardType[] {
  if (raw == null) return [RewardType.DB, RewardType.COMMUNICATE]
  if (!Array.isArray(raw)) throw new SchemaError('reward_basis must be an array', 'reward_basis')
  return raw.map((entry, i) => {
    const value = str(entry, `reward_basis[${i}]`)
    if (!REWARD_VALUES.has(value as RewardType)) {
      throw new SchemaError(`unknown reward type "${value}"`, `reward_basis[${i}]`)
    }
    return value as RewardType
  })
}

export function normalizeAction(raw: unknown, index: number): Action {
  const p = `actions[${index}]`
  const o = obj(raw, p)
  const requestor = (o.requestor === 'user' ? 'user' : 'assistant') as Action['requestor']
  return {
    action_id: str(o.action_id, `${p}.action_id`),
    requestor,
    name: str(o.name, `${p}.name`),
    arguments: normalizeArguments(o.arguments, `${p}.arguments`),
    info: optStr(o.info, `${p}.info`),
    compare_args: Array.isArray(o.compare_args) ? (o.compare_args as string[]) : null,
  }
}

export function normalizeEnvAssertion(raw: unknown, index: number): EnvAssertion {
  const p = `env_assertions[${index}]`
  const o = obj(raw, p)
  return {
    env_type: o.env_type === 'user' ? 'user' : 'assistant',
    func_name: str(o.func_name, `${p}.func_name`),
    arguments: normalizeArguments(o.arguments, `${p}.arguments`),
    assert_value: o.assert_value !== false,
    message: optStr(o.message, `${p}.message`),
  }
}

export function normalizeEnvFunctionCall(raw: unknown, index: number): EnvFunctionCall {
  const p = `initialization_actions[${index}]`
  const o = obj(raw, p)
  return {
    env_type: o.env_type === 'user' ? 'user' : 'assistant',
    func_name: str(o.func_name, `${p}.func_name`),
    arguments: normalizeArguments(o.arguments, `${p}.arguments`),
  }
}

export function normalizeMessage(raw: unknown, index: number): Message {
  const p = `message_history[${index}]`
  const o = obj(raw, p)
  const role = str(o.role, `${p}.role`)
  if (!['system', 'user', 'assistant', 'tool'].includes(role)) {
    throw new SchemaError(`unknown message role "${role}"`, `${p}.role`)
  }
  const toolCalls = Array.isArray(o.tool_calls)
    ? o.tool_calls.map((tc, i) => normalizeToolCall(tc, `${p}.tool_calls[${i}]`))
    : null
  return {
    role: role as Message['role'],
    content: optStr(o.content, `${p}.content`),
    tool_calls: toolCalls,
    tool_call_id: optStr(o.tool_call_id, `${p}.tool_call_id`),
    name: optStr(o.name, `${p}.name`),
    turn_idx: typeof o.turn_idx === 'number' ? o.turn_idx : null,
    timestamp: optStr(o.timestamp, `${p}.timestamp`),
  }
}

function normalizeToolCall(raw: unknown, path: string): ToolCall {
  const o = obj(raw, path)
  return {
    id: typeof o.id === 'string' ? o.id : '',
    name: str(o.name, `${path}.name`),
    arguments: normalizeArguments(o.arguments, `${path}.arguments`),
    requestor: o.requestor === 'user' ? 'user' : 'assistant',
  }
}

function normalizeInstructions(raw: unknown, path: string): UserInstructions {
  if (typeof raw === 'string') return raw
  const o = obj(raw, path)
  return {
    domain: str(o.domain, `${path}.domain`),
    reason_for_call: str(o.reason_for_call, `${path}.reason_for_call`),
    known_info: optStr(o.known_info, `${path}.known_info`),
    unknown_info: optStr(o.unknown_info, `${path}.unknown_info`),
    task_instructions: str(o.task_instructions, `${path}.task_instructions`),
  }
}

/** Flatten a structured instruction block into a plain prompt string. */
export function instructionText(instructions: UserInstructions): string {
  if (typeof instructions === 'string') return instructions
  const lines = [instructions.task_instructions]
  if (instructions.reason_for_call) lines.unshift(instructions.reason_for_call)
  if (instructions.known_info) lines.push(`Known info: ${instructions.known_info}`)
  if (instructions.unknown_info) lines.push(`Unknown info: ${instructions.unknown_info}`)
  return lines.join('\n')
}

function normalizeEvaluationCriteria(raw: unknown): EvaluationCriteria | null {
  if (raw == null) return null
  const o = obj(raw, 'evaluation_criteria')
  return {
    actions: Array.isArray(o.actions) ? o.actions.map(normalizeAction) : null,
    env_assertions: Array.isArray(o.env_assertions) ? o.env_assertions.map(normalizeEnvAssertion) : null,
    communicate_info: Array.isArray(o.communicate_info) ? (o.communicate_info as string[]) : null,
    nl_assertions: Array.isArray(o.nl_assertions) ? (o.nl_assertions as string[]) : null,
    reward_basis: normalizeRewardBasis(o.reward_basis),
  }
}

function normalizeInitialState(raw: unknown): InitialState | null {
  if (raw == null) return null
  const o = obj(raw, 'initial_state')
  return {
    initialization_data: o.initialization_data == null ? null : obj(o.initialization_data, 'initial_state.initialization_data'),
    initialization_actions: Array.isArray(o.initialization_actions)
      ? o.initialization_actions.map(normalizeEnvFunctionCall)
      : null,
    message_history: Array.isArray(o.message_history) ? o.message_history.map(normalizeMessage) : null,
  }
}

/** Validate a raw loaded JSON object into a normalized {@link Task}. */
export function validateTask(raw: unknown): Task {
  const o = obj(raw, 'task')
  const scenario = obj(o.user_scenario, 'user_scenario')
  return {
    id: str(o.id, 'id'),
    description: o.description == null ? null : obj(o.description, 'description'),
    user_scenario: {
      persona: optStr(scenario.persona, 'user_scenario.persona'),
      instructions: normalizeInstructions(scenario.instructions, 'user_scenario.instructions'),
    },
    ticket: optStr(o.ticket, 'ticket'),
    initial_state: normalizeInitialState(o.initial_state),
    evaluation_criteria: normalizeEvaluationCriteria(o.evaluation_criteria),
    issues: Array.isArray(o.issues) ? o.issues : null,
    required_documents: Array.isArray(o.required_documents) ? (o.required_documents as string[]) : null,
    user_tools: Array.isArray(o.user_tools) ? (o.user_tools as string[]) : null,
    agent_opener: optStr(o.agent_opener, 'agent_opener'),
  }
}

/** Validate an array of raw task JSON objects. */
export function validateTasks(raw: unknown): Task[] {
  if (!Array.isArray(raw)) throw new SchemaError('expected task array', 'tasks')
  return raw.map((entry) => validateTask(entry))
}

/** Unwrap the upstream task collection shapes: array, `{tasks: [...]}`, `{tasks: {id: task}}`, or a bare map. */
function unwrapCollection(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>
    const inner = 'tasks' in o ? o.tasks : o
    if (Array.isArray(inner)) return inner
    if (inner && typeof inner === 'object') return Object.values(inner as Record<string, unknown>)
  }
  throw new SchemaError('unrecognized task collection shape', 'tasks')
}

export interface CollectionValidation {
  tasks: Task[]
  errors: { id: string; message: string }[]
}

/** Validate a whole upstream collection, tolerating per-task schema errors so one bad record cannot drop the batch. */
export function validateTaskCollection(raw: unknown): CollectionValidation {
  const entries = unwrapCollection(raw)
  const tasks: Task[] = []
  const errors: { id: string; message: string }[] = []
  for (const entry of entries) {
    try {
      tasks.push(validateTask(entry))
    } catch (error) {
      const id =
        entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).id === 'string'
          ? ((entry as Record<string, unknown>).id as string)
          : '<unknown>'
      errors.push({ id, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { tasks, errors }
}
