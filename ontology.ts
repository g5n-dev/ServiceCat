export const ontologyLimits = {
  nodes: 500,
  edges: 2000,
  name: 80,
  description: 500,
  autoNodes: 2000,
  autoEdges: 5000,
  caseTags: 5000,
  tagsPerTurn: 12,
} as const

export const manualNodeTypes = ['concept', 'product', 'process', 'policy', 'organization'] as const
export const manualEdgeTypes = [
  'related',
  'contains',
  'requires',
  'appliesTo',
  'synonym',
  'references',
] as const

export type NodeType =
  'document' | 'category' | 'keyword' | 'intent' | 'capability' | (typeof manualNodeTypes)[number]
export type EdgeType =
  'belongsTo' | 'hasKeyword' | 'triggeredBy' | 'invokes' | 'hasChild' | (typeof manualEdgeTypes)[number]
export type OntologySource = 'tenant' | 'platform' | 'rule' | 'shared' | 'manual'

export const identifierPrefix = /^[A-Za-z][A-Za-z0-9_-]{0,15}$/
export type OntologyIdentifier = {
  kind: 'order' | 'product'
  prefix: string
  digits: number
}

export type OntologyNode = {
  id: string
  name: string
  type: NodeType
  source: OntologySource
  description?: string
  identifier?: OntologyIdentifier
  ref?: string
  status?: 'draft' | 'modified' | 'published' | 'enabled' | 'disabled'
  revision?: string
  liveRevision?: string
}

export type OntologyEdge = {
  id: string
  from: string
  to: string
  type: EdgeType
  source: OntologySource
  description?: string
  revision?: string
}

export type CaseTag = {
  id: string
  sessionId: string
  messageId: string
  nodeId: string
  by: string
  at: number
}

export type Ontology = {
  nodes: OntologyNode[]
  edges: OntologyEdge[]
  truncated: boolean
  tags?: CaseTag[]
}
