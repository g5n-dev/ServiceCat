/**
 * Environment adapter seam for the τ²-bench ServiceCat adapter.
 *
 * Upstream environments are Python `Environment` instances that own a
 * read/write tool kit, a policy string, and agent/user DBs. This module
 * defines the adapter-side contract and ships one deterministic in-memory
 * implementation for the bundled `mock` domain. Real airline/retail/telecom/
 * banking/intake environments are not re-implemented here; constructing one
 * is an explicit unresolved boundary (see docs/tau2-audit/audit.md).
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  EnvAssertion,
  EnvFunctionCall,
  InitializationData,
  Message,
  ToolRequestor,
} from './protocol.ts'
import { SchemaError } from './schema.ts'

export type ToolKind = 'READ' | 'WRITE' | 'ASSERTION'

export interface ToolSignature {
  name: string
  short_desc: string
  kind: ToolKind
  requestor: ToolRequestor
}

/** Adapter-side environment contract. */
export interface EnvironmentAdapter {
  readonly domainName: string
  readonly policy: string
  readonly toolSignatures: ToolSignature[]
  makeToolCall(requestor: ToolRequestor, name: string, args: Record<string, unknown>): unknown
  runEnvFunctionCall(call: EnvFunctionCall): unknown
  runEnvAssertion(assertion: EnvAssertion): boolean
  getDbHash(): string | null
  getUserDbHash(): string | null
  applyInitialization(
    data: InitializationData | null,
    actions: EnvFunctionCall[] | null,
    messageHistory: Message[] | null,
  ): void
  /** Deep independent copy used to build a fresh gold environment. */
  clone(): EnvironmentAdapter
}

/** Canonical JSON: keys sorted recursively, serialized deterministically. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(',')}}`
}

/** Adapter-local DB hash. NOT comparable to upstream Pydantic hashes. */
export function stableHash(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

interface MockTask {
  task_id: string
  title: string
  description: string | null
  status: 'pending' | 'completed'
}
interface MockUser {
  user_id: string
  name: string
  tasks: string[]
}
interface MockNotification {
  notification_id: string
  message: string
  status: string
  task_id: string | null
}
interface MockDb {
  tasks: Record<string, MockTask>
  users: Record<string, MockUser>
}
interface MockUserDb {
  notifications: Record<string, MockNotification>
}

const MOCK_TOOL_SIGNATURES: ToolSignature[] = [
  { name: 'create_task', short_desc: 'Create a task for an existing user.', kind: 'WRITE', requestor: 'assistant' },
  { name: 'get_users', short_desc: 'List all users in the database.', kind: 'READ', requestor: 'assistant' },
  { name: 'update_task_status', short_desc: 'Update a task status to pending or completed.', kind: 'WRITE', requestor: 'assistant' },
  { name: 'transfer_to_human_agents', short_desc: 'Transfer the call to a human agent.', kind: 'WRITE', requestor: 'assistant' },
  { name: 'check_notifications', short_desc: 'List the user notifications.', kind: 'READ', requestor: 'user' },
  { name: 'dismiss_notification', short_desc: 'Mark a notification as read.', kind: 'WRITE', requestor: 'user' },
]

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export class MockEnvironment implements EnvironmentAdapter {
  readonly domainName = 'mock'
  private policyText: string
  private db: MockDb
  private userDb: MockUserDb

  constructor(policy: string, db: MockDb, userDb: MockUserDb) {
    this.policyText = policy
    this.db = db
    this.userDb = userDb
  }

  static fromSnapshot(baseDir: string): MockEnvironment {
    const db = readJson(join(baseDir, 'db.json')) as MockDb
    const userDb = readJson(join(baseDir, 'user_db.json')) as MockUserDb
    const policy = readFileSync(join(baseDir, 'policy.md'), 'utf8')
    return new MockEnvironment(policy, db, userDb)
  }

  get policy(): string {
    return this.policyText
  }

  get toolSignatures(): ToolSignature[] {
    return MOCK_TOOL_SIGNATURES
  }

  clone(): MockEnvironment {
    return new MockEnvironment(
      this.policyText,
      structuredClone(this.db),
      structuredClone(this.userDb),
    )
  }

  private assertUser(user_id: unknown): asserts user_id is string {
    if (typeof user_id !== 'string' || !(user_id in this.db.users)) {
      throw new Error(`User ${String(user_id)} not found`)
    }
  }

  private agentTool(name: string, args: Record<string, unknown>): unknown {
    switch (name) {
      case 'get_users':
        return Object.values(this.db.users).map((u) => ({ ...u, tasks: [...u.tasks] }))
      case 'create_task': {
        this.assertUser(args.user_id)
        const task_id = `task_${Object.keys(this.db.tasks).length + 1}`
        const task: MockTask = {
          task_id,
          title: String(args.title ?? ''),
          description: typeof args.description === 'string' ? args.description : null,
          status: 'pending',
        }
        this.db.tasks[task_id] = task
        this.db.users[args.user_id as string].tasks.push(task_id)
        return task
      }
      case 'update_task_status': {
        const task_id = String(args.task_id)
        if (!(task_id in this.db.tasks)) throw new Error(`Task ${task_id} not found`)
        const status = args.status === 'completed' ? 'completed' : 'pending'
        this.db.tasks[task_id].status = status
        return this.db.tasks[task_id]
      }
      case 'transfer_to_human_agents':
        return `Transferred to a human agent. Summary: ${String(args.summary ?? '')}`
      default:
        throw new Error(`Unknown assistant tool: ${name}`)
    }
  }

  private userTool(name: string, args: Record<string, unknown>): unknown {
    switch (name) {
      case 'check_notifications':
        return Object.values(this.userDb.notifications).map((n) => ({ ...n }))
      case 'dismiss_notification': {
        const notification_id = String(args.notification_id)
        if (!(notification_id in this.userDb.notifications)) {
          throw new Error(`Notification ${notification_id} not found`)
        }
        this.userDb.notifications[notification_id].status = 'read'
        return `Notification ${notification_id} dismissed`
      }
      default:
        throw new Error(`Unknown user tool: ${name}`)
    }
  }

  makeToolCall(requestor: ToolRequestor, name: string, args: Record<string, unknown>): unknown {
    return requestor === 'user' ? this.userTool(name, args) : this.agentTool(name, args)
  }

  private assertNumberOfTasks(user_id: string, expected: number): boolean {
    this.assertUser(user_id)
    return this.db.users[user_id].tasks.length === expected
  }

  private assertTaskStatus(task_id: string, expected: string): boolean {
    if (!(task_id in this.db.tasks)) throw new Error(`Task ${task_id} not found`)
    return this.db.tasks[task_id].status === expected
  }

  private assertNotificationStatus(notification_id: string, expected: string): boolean {
    if (!(notification_id in this.userDb.notifications)) {
      throw new Error(`Notification ${notification_id} not found`)
    }
    return this.userDb.notifications[notification_id].status === expected
  }

  runEnvFunctionCall(call: EnvFunctionCall): unknown {
    const { func_name, arguments: args, env_type } = call
    switch (func_name) {
      case 'assert_number_of_tasks':
        return this.assertNumberOfTasks(String(args.user_id), Number(args.expected_number))
      case 'assert_task_status':
        return this.assertTaskStatus(String(args.task_id), String(args.expected_status))
      case 'assert_notification_status':
        return this.assertNotificationStatus(String(args.notification_id), String(args.expected_status))
      case 'add_notification':
        this.userDb.notifications[String(args.notification_id)] = {
          notification_id: String(args.notification_id),
          message: String(args.message),
          status: 'unread',
          task_id: typeof args.task_id === 'string' ? args.task_id : null,
        }
        return this.userDb.notifications[String(args.notification_id)]
      default:
        // Upstream `run_env_function_call` resolves the name on the toolkit,
        // so a regular read/write tool can also be invoked as an init action.
        return this.makeToolCall(env_type, func_name, args)
    }
  }

  runEnvAssertion(assertion: EnvAssertion): boolean {
    const res = this.runEnvFunctionCall(assertion)
    if (typeof res !== 'boolean') throw new SchemaError(`assertion ${assertion.func_name} did not return bool`, 'env_assertion')
    return res === assertion.assert_value
  }

  getDbHash(): string {
    return stableHash(this.db)
  }

  getUserDbHash(): string {
    return stableHash(this.userDb)
  }

  applyInitialization(
    data: InitializationData | null,
    actions: EnvFunctionCall[] | null,
    messageHistory: Message[] | null,
  ): void {
    if (data?.agent_data) this.db = structuredClone(data.agent_data) as unknown as MockDb
    if (data?.user_data) this.userDb = structuredClone(data.user_data) as unknown as MockUserDb
    for (const action of actions ?? []) this.runEnvFunctionCall(action)
    // Replay tool calls recorded in the initial message history onto the env.
    for (const message of messageHistory ?? []) {
      for (const call of message.tool_calls ?? []) {
        this.makeToolCall(call.requestor, call.name, call.arguments)
      }
    }
  }
}
