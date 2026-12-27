/**
 * Drive one τ²-bench task through the real local ServiceCat pipeline.
 *
 * The trace is read back from the live ServiceCat State: real session, real
 * user message, real intents, real tasks and real decision records. Write
 * tasks that reach the approval queue are approved through the real approval /
 * receipt contract; the resulting status and decisions are recorded.
 */

import type { Intent, Session, Task } from '../../shared.ts'
import type { ServiceCatHandle, TaskDecision } from './servicecat.ts'
import { mapAction } from './mapping.ts'
import { instructionText } from './schema.ts'
import type { Task as Tau2Task } from './protocol.ts'

export interface TraceMessage {
  id: string
  role: string
  text: string
}

export interface TraceIntent {
  id: string
  type: string
  status: string
  ruleId?: string
  capabilityId?: string
  entities: Record<string, unknown>
}

export interface TraceTask {
  id: string
  capabilityId: string
  status: string
  approval: boolean
  orderOperation?: string
  input: Record<string, unknown>
  decisions: TaskDecision[]
}

export interface ServiceCatTrace {
  sessionId: string
  messageId: string
  agentId: string
  channel: string
  /** Raw τ task prompt (provenance, not sent to the matcher). */
  prompt: string
  /** Deterministic utterance actually sent to the live session. */
  serviceCatText: string
  messages: TraceMessage[]
  intents: TraceIntent[]
  tasks: TraceTask[]
  decisions: TaskDecision[]
  /** Mapped regression target route. */
  mappedRoute: string
  /** Route actually produced by the live matcher (first intent, else unknown). */
  actualRoute: string
  /** Whether every waiting-approval write was approved through the real contract. */
  approved: boolean
}

function firstActionName(task: Tau2Task): string | null {
  return task.evaluation_criteria?.actions?.[0]?.name ?? null
}

export interface TraceOptions {
  agentId: string
  /** Approve waiting-approval write tasks through the real contract. */
  approveWrites: boolean
  /** Override the deterministic utterance (defaults to the mapped trigger). */
  serviceCatText?: string
}

/**
 * Run the task against the live ServiceCat workspace.
 *
 * @param serviceCat open handle
 * @param task τ task (schema-validated)
 */
export async function runServiceCatTrace(
  serviceCat: ServiceCatHandle,
  task: Tau2Task,
  options: TraceOptions,
): Promise<ServiceCatTrace> {
  const actionName = firstActionName(task)
  const mapping = mapAction(actionName ?? '')
  const prompt = instructionText(task.user_scenario.instructions) || task.ticket || task.id
  const serviceCatText = options.serviceCatText ?? mapping.trigger

  const session = await serviceCat.createSession(options.agentId, 'chat')
  const sent = await serviceCat.sendMessage(session.id, serviceCatText)
  await serviceCat.refresh()

  const live: Session | undefined = serviceCat.session(session.id)
  const messages: TraceMessage[] = (live?.messages ?? []).map((m) => ({
    id: m.id,
    role: m.role,
    text: m.text,
  }))

  const intents: TraceIntent[] = (live?.intents ?? []).map((i: Intent) => ({
    id: i.id,
    type: i.type,
    status: i.status,
    ruleId: i.ruleId,
    capabilityId: i.capabilityId,
    entities: { ...(i.entities ?? {}) },
  }))

  const liveTasks = serviceCat.tasksFor(session.id)
  let approved = true
  const tasks: TraceTask[] = []
  for (const job of liveTasks) {
    let decisions = await serviceCat.decisions(job.id)
    if (options.approveWrites && job.status === 'waiting_approval') {
      await serviceCat.approve(job.id)
      decisions = await serviceCat.decisions(job.id)
    } else {
      approved = false
    }
    tasks.push({
      id: job.id,
      capabilityId: job.capabilityId,
      status: serviceCat.tasksFor(session.id).find((x: Task) => x.id === job.id)?.status ?? job.status,
      approval: Boolean(job.approval),
      orderOperation: job.orderOperation,
      input: { ...(job.input ?? {}) },
      decisions,
    })
  }

  const allDecisions = tasks.flatMap((t) => t.decisions)
  const actualRoute = intents[0]?.type ?? 'unknown'

  return {
    sessionId: session.id,
    messageId: sent.id,
    agentId: options.agentId,
    channel: 'chat',
    prompt,
    serviceCatText,
    messages,
    intents,
    tasks,
    decisions: allDecisions,
    mappedRoute: mapping.route,
    actualRoute,
    approved,
  }
}
