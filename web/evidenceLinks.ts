import type { EvidenceReport, RunInfo } from '../evidence.ts'
import type { OntologyNode } from '../ontology.ts'

export type EntityFilter = Pick<OntologyNode, 'id' | 'name' | 'type'>
type Pin = Pick<RunInfo, 'run' | 'revision'>
export type GraphLink = { primary: Pin; secondary?: Pin; nodeId: string }

export function entityFilter({ id, type, name }: EntityFilter): EntityFilter {
  return { id, type, name }
}

export function graphLink(nodeId: string, primary: Pin, secondary?: Pin): GraphLink {
  const pin = ({ run, revision }: Pin) => ({ run, revision })
  return { nodeId, primary: pin(primary), secondary: secondary && pin(secondary) }
}

export function sameBatch(a?: Pin, b?: Pin) {
  return a?.run === b?.run && a?.revision === b?.revision
}

// Check both responses. A same-name replacement can arrive between the
// index and report requests (even if only the comparison side changed).
export function linkedRuns(origin: GraphLink, runs: Pin[]) {
  const { primary, secondary } = origin
  if (!runs.some((x) => sameBatch(x, primary)) || (secondary && !runs.some((x) => sameBatch(x, secondary))))
    return { run: '', other: '' }
  return { run: primary.run, other: secondary?.run ?? '' }
}

export function linkedReport(origin: GraphLink, report: Pick<EvidenceReport, 'run' | 'other'>) {
  return sameBatch(origin.primary, report.run) && sameBatch(origin.secondary, report.other)
}

// Swapping sides must move the original pins, never renew them by name.
export function changeLink(origin: GraphLink, run: string, other: string, runs: Pin[]) {
  const pins = [origin.primary, origin.secondary]
  if (!pins.some((x) => x && (x.run === run || x.run === other))) return
  const find = (name: string) => pins.find((p) => p?.run === name) ?? runs.find((p) => p.run === name)
  const a = find(run)
  const b = other ? find(other) : undefined
  if (a && (!other || b)) return graphLink(origin.nodeId, a, b)
}
