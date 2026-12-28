/**
 * Orchestrate the real local ServiceCat integration over bundled τ tasks.
 *
 * For each task a live session is created, the deterministic trigger utterance
 * is sent, and the real intents/tasks/decisions are read back from the live
 * State. Failed routings (replayed route differs from the mapped target) are
 * registered into the existing ServiceCat regression suite and re-run through
 * the real compare pipeline.
 *
 * This exercises the production ServiceCat routing, approval and receipt
 * contract locally. It does not call any cloud model and produces no official
 * τ²-bench score.
 */

import { openServiceCat, type ServiceCatHandle } from './servicecat.ts'
import { runServiceCatTrace, type ServiceCatTrace } from './scenario.ts'
import { buildRegressionCase, registerInServiceCat, type RegressionCase } from './regression.ts'
import type { LineageRecord } from './lineage.ts'
import type { Task } from './protocol.ts'

export interface IntegrationOptions {
  approveWrites: boolean
  agentId?: string
}

export interface IntegrationTrace {
  taskId: string
  trace: ServiceCatTrace
  replayPassed: boolean
}

export interface IntegrationReport {
  traces: IntegrationTrace[]
  cases: RegressionCase[]
  counts: { tasks: number; traced: number; replayPassed: number; replayFailed: number; registered: number }
}

/** Run traces over all tasks, then register failed routings into the live suite. */
export async function runIntegration(
  tasks: Task[],
  options: IntegrationOptions,
): Promise<{ serviceCat: ServiceCatHandle; report: IntegrationReport }> {
  const serviceCat = await openServiceCat()
  try {
    const agents = serviceCat.agents()
    const agentId = options.agentId ?? agents.find((a) => a.enabled)?.id ?? agents[0]?.id
    if (!agentId) throw new Error('No enabled agent in the isolated ServiceCat workspace')

    const traces: IntegrationTrace[] = []
    for (const task of tasks) {
      const trace = await runServiceCatTrace(serviceCat, task, { agentId, approveWrites: options.approveWrites })
      const replayPassed = trace.actualRoute === trace.mappedRoute
      traces.push({ taskId: task.id, trace, replayPassed })
    }

    // Build a minimal lineage record so the shared regression builder can reuse
    // the τ failure attribution path. The ServiceCat-side routing result is
    // recorded separately and never conflated with the τ mock reward.
    const cases: RegressionCase[] = []
    for (const entry of traces) {
      if (entry.replayPassed) continue
      const task = tasks.find((t) => t.id === entry.taskId)
      if (!task) continue
      const stubRecord: LineageRecord = {
        id: `sc-trace-${entry.trace.sessionId}`,
        task_id: entry.taskId,
        trial: 0,
        seed: null,
        mode: 'text',
        timestamp: '',
        start_time: '',
        end_time: '',
        duration: 0,
        termination_reason: 'agent_stop',
        reward_info: { reward: 0, reward_basis: null, reward_breakdown: null, info: { source: 'servicecat-routing' } },
        messages: entry.trace.messages.map((m) => ({
          role: m.role as import('./protocol.ts').Message['role'],
          content: m.text,
          tool_calls: null,
          tool_call_id: null,
        })),
        agent_used: 'servicecat-local',
        adapter_version: '0.1.0-deterministic',
        upstream_commit: '',
        taskRef: { id: entry.taskId, purpose: null, reward_basis: null },
        taskPrompt: entry.trace.prompt,
        envHashes: { agent: null, user: null },
      }
      const regression = buildRegressionCase(stubRecord, task, entry.trace)
      const registered = await registerInServiceCat(serviceCat, regression)
      cases.push(registered)
    }

    const report: IntegrationReport = {
      traces,
      cases,
      counts: {
        tasks: tasks.length,
        traced: traces.length,
        replayPassed: traces.filter((t) => t.replayPassed).length,
        replayFailed: traces.filter((t) => !t.replayPassed).length,
        registered: cases.length,
      },
    }
    return { serviceCat, report }
  } catch (error) {
    await serviceCat.close()
    throw error
  }
}
