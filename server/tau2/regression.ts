/**
 * Convert failed τ²-bench trials into real ServiceCat regression cases and
 * register them through the existing ServiceCat regression pipeline.
 *
 * The ServiceCat suite selects rows as
 * `{ agentId, source: { kind: 'turn', sessionId }, rows: [{ id, text, expected }] }`
 * where `expected` is a route sequence joined by the ServiceCat separator.
 *
 * Unlike the earlier projection-only version, every case here is anchored to a
 * real live trace: `sessionId` and `messageId` come from the actual ServiceCat
 * session, the row text is the deterministic utterance sent on that turn, and
 * `expected` is the mapped seeded route. Registration hits the real
 * `/evaluations/collect` endpoint; the saved evaluation is then re-run through
 * the real `/quality/compare` pipeline, recording the replayed route and pass
 * result plus the source link.
 */

import { sequenceSeparator } from '../../routing.ts'
import { attribute, primaryCause } from './attribution.ts'
import type { LineageRecord } from './lineage.ts'
import type { Task } from './protocol.ts'
import type { ServiceCatHandle, CompareRow, RegressionSelection } from './servicecat.ts'

/** Minimal live-trace reference required to anchor a regression case. */
export interface RegressionTraceRef {
  sessionId: string
  messageId: string
  agentId: string
  serviceCatText: string
  mappedRoute: string
}

export interface Tau2RegressionEnvelope {
  simulationId: string
  taskId: string
  trial: number | null
  cause: string
  reward: number
  rewardBreakdown: Record<string, number> | null
  expectedActionSequence: string[]
  actualToolSequence: string[]
  lineageRecordId: string
  sourceLink: { kind: 'turn'; sessionId: string; messageId: string }
}

export interface ServiceCatRegressionRow {
  id: string
  text: string
  expected: string
}

export interface ServiceCatRegressionSelection {
  agentId: string
  source: { kind: 'turn'; sessionId: string }
  rows: ServiceCatRegressionRow[]
}

export interface RegisteredReplay {
  evaluationId: string
  actual: string
  passed: boolean
  status: string
  source: { kind: 'turn'; sessionId: string; messageId: string }
}

export interface RegressionCase {
  envelope: Tau2RegressionEnvelope
  serviceCatSelection: ServiceCatRegressionSelection
  /** Populated after `registerInServiceCat` runs against the live workspace. */
  registration?: {
    collect: { ids: string[]; added: number; skipped: number }
    replay: RegisteredReplay | null
  }
}

function expectedActionSequence(task: Task): string[] {
  return (task.evaluation_criteria?.actions ?? []).map((a) => a.name)
}

function actualToolSequence(record: LineageRecord): string[] {
  const sequence: string[] = []
  for (const m of record.messages) {
    for (const call of m.tool_calls ?? []) sequence.push(call.name)
  }
  return sequence
}

/** Build a regression case anchored to a real live ServiceCat trace. */
export function buildRegressionCase(
  record: LineageRecord,
  task: Task,
  trace: RegressionTraceRef,
): RegressionCase {
  const attributions = attribute(task.evaluation_criteria, record.reward_info, record.termination_reason)
  const primary = primaryCause(attributions)
  const expected = expectedActionSequence(task)
  const actual = actualToolSequence(record)

  const row: ServiceCatRegressionRow = {
    id: trace.messageId,
    text: trace.serviceCatText,
    expected: trace.mappedRoute,
  }

  const selection: ServiceCatRegressionSelection = {
    agentId: trace.agentId,
    source: { kind: 'turn', sessionId: trace.sessionId },
    rows: [row],
  }

  return {
    envelope: {
      simulationId: record.id,
      taskId: record.task_id,
      trial: record.trial,
      cause: primary.cause,
      reward: record.reward_info?.reward ?? 0,
      rewardBreakdown: record.reward_info?.reward_breakdown ?? null,
      expectedActionSequence: expected,
      actualToolSequence: actual,
      lineageRecordId: record.id,
      sourceLink: { kind: 'turn', sessionId: trace.sessionId, messageId: trace.messageId },
    },
    serviceCatSelection: selection,
  }
}

/**
 * Register the case against the live ServiceCat workspace and re-run the saved
 * evaluation through the real compare pipeline.
 */
export async function registerInServiceCat(
  serviceCat: ServiceCatHandle,
  regression: RegressionCase,
): Promise<RegressionCase> {
  const selection: RegressionSelection = regression.serviceCatSelection
  const collect = await serviceCat.collectEvaluation(selection)

  const rows = await serviceCat.compare()
  const source = regression.envelope.sourceLink
  const match: CompareRow | undefined = rows.find(
    (r) => r.messageId === source.messageId && r.sessionId === source.sessionId,
  )

  let replay: RegisteredReplay | null = null
  if (match) {
    replay = {
      evaluationId: match.id,
      actual: match.live.actual,
      passed: match.live.passed,
      status: match.live.status,
      source,
    }
  }

  return {
    ...regression,
    registration: { collect, replay },
  }
}

/** Filter lineage records to failed trials suitable for regression. */
export function failedRecords(records: LineageRecord[]): LineageRecord[] {
  return records.filter((r) => (r.reward_info?.reward ?? 0) < 1)
}

/** Re-export the separator for callers composing route sequences. */
export { sequenceSeparator }
