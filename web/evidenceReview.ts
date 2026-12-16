import { createContext } from 'react'
import { needsTagReview, type TagGroup } from '../evidenceOntology'
import type { OntologyNode } from '../ontology'
import type { Action } from './EvidenceOverride'
import type { EntityFilter } from './evidenceLinks'
import { api } from './ui'

// Rule comparisons can be opened over the ontology workspace. Only invalidate
// its tag decisions, leaving the loaded report and the current rule draft alone.
export const TagReviewContext = createContext<{
  entity?: EntityFilter
  changed: () => void
  reload?: (signal: AbortSignal) => Promise<void>
}>({ changed: () => {} })
export const staleReport = '批次已变化，请重新加载评测结果。'
export const ontologyPath = '/evidence/ontology'

export function writeReview(
  group: TagGroup,
  runRevision: string,
  action: Action,
  node: OntologyNode | undefined,
  sampleId: string | undefined,
  signal: AbortSignal,
  view: 'sample' | 'group',
  queueEntityId?: string,
) {
  return api<TagGroup>(
    ontologyPath + (view === 'sample' ? '?view=sample' : queueEntityId ? '?view=group' : ''),
    {
      run: group.run,
      runRevision,
      label: group.label,
      revision: group.revision,
      ...(sampleId && { sampleId }),
      ...(queueEntityId && { queueEntityId }),
      action,
      ...(action === 'confirm' && { nodeId: node?.id, nodeRevision: node?.revision }),
    },
    'POST',
    AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  )
}

export function reviewMessage(group: TagGroup, action: Action, next: TagGroup, sampleId?: string) {
  if (action === 'accept') return '此样本已沿用默认值'
  if (sampleId && action === 'reset' && needsTagReview(next, sampleId)) return '例外已移除，此样本仍需复核'
  if (sampleId) return action === 'reset' ? '已恢复跟随批次' : '已更新单样本处置'
  if (action !== 'reset' && group.pendingSampleIds?.length) return '已确认增量样本'
  return action === 'confirm' ? '标签映射已确认' : action === 'ignore' ? '标签已忽略' : '已撤销标签处置'
}
