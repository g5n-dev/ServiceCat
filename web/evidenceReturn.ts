import type { EvidenceReport, Sample } from '../evidence.ts'
import { sourceTurn } from '../evidenceOntology.ts'
import type { RuleVersion } from '../evidenceRules.ts'
import type { OntologyNode } from '../ontology.ts'
import type { Scope, TagFilter } from './evidenceQueue.ts'

// The two most recent runs can change while the operator is looking at a
// turn. Remember the original order even if neither selector was touched.
export function pinEvidenceRuns(report: EvidenceReport) {
  return { run: report.run.run, other: report.other?.run ?? '' }
}

type Side = 'a' | 'b'
export type TurnAnchor = {
  a: string
  revisionA: string
  b?: string
  revisionB?: string
  side: Side
  sampleId: string
  peerId?: string
  turnId: string
}

// A manual link can change without changing either run revision. Track
// the exact partner (including absence) of the sample that opened the turn.
function partner(report: EvidenceReport, side: Side, id: string) {
  return report.matches.find((m) => m[side] === id)?.[side === 'a' ? 'b' : 'a']
}

export function turnAnchor(report: EvidenceReport, side: Side, sample: Sample): TurnAnchor | undefined {
  const turnId = sourceTurn(sample)
  if (!turnId || (side === 'b' && !report.other)) return
  return {
    a: report.run.id,
    revisionA: report.run.revision,
    b: report.other?.id,
    revisionB: report.other?.revision,
    side,
    sampleId: sample.id,
    peerId: partner(report, side, sample.id),
    turnId,
  }
}

export function resolveTurnAnchor(report: EvidenceReport, anchor: TurnAnchor): Sample | undefined {
  if (
    report.run.id !== anchor.a ||
    report.run.revision !== anchor.revisionA ||
    report.other?.id !== anchor.b ||
    report.other?.revision !== anchor.revisionB
  )
    return
  const { side, sampleId, peerId, turnId } = anchor
  const sample = report[side].find((s) => s.id === sampleId)
  if (!sample || sourceTurn(sample) !== turnId || partner(report, side, sampleId) !== peerId) return
  if (peerId && !report[side === 'a' ? 'b' : 'a'].some((s) => s.id === peerId)) return
  return sample
}

// Only navigation and filter values belong in the visit. In particular,
// never retain a report, review outcome, queue, HTML element or raw sample.
export type RuleReturn = {
  anchor: TurnAnchor
  version: string
  index: number
  query: string
  filter: string
  tagFilter: TagFilter
  scope: Scope
  chosen?: Pick<OntologyNode, 'id' | 'name' | 'type'>
  page?: number
  position: number
}

export function resolveRuleReturn(
  report: EvidenceReport,
  version: RuleVersion | undefined,
  point: RuleReturn,
) {
  if (!version || version.id !== point.version) return
  const size = (version.checks?.length ?? 0) + version.gates.length
  if (!Number.isInteger(point.index) || point.index < 0 || point.index >= size) return
  const sample = resolveTurnAnchor(report, point.anchor)
  if (!sample) return
  const side = point.anchor.side === 'a' ? 'A' : 'B'
  const key = side === 'A' ? sample.id : (point.anchor.peerId ?? sample.id)
  return {
    ...point,
    target: { key, sample, side, position: point.position, message: '刚查看的原轮' } as const,
  }
}

export type RuleArrival = ReturnType<typeof resolveRuleReturn>
