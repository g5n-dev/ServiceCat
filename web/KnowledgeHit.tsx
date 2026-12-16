import type { LibraryView, Match } from '../knowledge'
import { navigateHash, seedVisitState } from './navigation'

type Reference = Pick<Match, 'scope' | 'id' | 'entityId' | 'liveRevision'>
export type KnowledgeHit = Reference & { mode: 'read' | 'edit' }

// Search queries, snippets and even document IDs stay out of serialized history.
export function openKnowledgeHit(hit: Reference, mode: KnowledgeHit['mode'] = 'read') {
  const { scope, id, entityId, liveRevision } = hit
  navigateHash('knowledge?tab=' + scope, false, true)
  seedVisitState('knowledge.hit', { scope, id, entityId, liveRevision, mode } satisfies KnowledgeHit)
}

export function resolveKnowledgeHit(library: LibraryView, hit: KnowledgeHit) {
  if (!hit.entityId || !hit.liveRevision) return
  return library[hit.scope].find(
    (row) =>
      row.id === hit.id &&
      row.entityId === hit.entityId &&
      row.liveRevision === hit.liveRevision &&
      row.publishedAt &&
      (!row.modified || row.live),
  )
}
