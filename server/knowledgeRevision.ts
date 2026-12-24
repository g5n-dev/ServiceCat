import { createHash } from 'node:crypto'
import type { OntologyNode } from '../ontology.ts'

// This is the wire fingerprint used by existing evidence decisions. Keep
// field order and null slots stable for pre-versioned documents.
export function reviewRevision(node: OntologyNode) {
  return createHash('sha256')
    .update(
      JSON.stringify([node.id, node.type, node.source, node.name, node.ref, node.revision, node.description]),
    )
    .digest('hex')
}

export type SourceDocument = {
  evidenceRevision?: string
  liveRevision?: string
  id: string
  ref: string
  name: string
  source: 'platform' | 'tenant'
  category?: string
  keywords: string[]
  status: 'published' | 'modified' | 'draft'
}
