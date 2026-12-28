export type KnowledgeScope = 'platform' | 'tenant'
export type Article = {
  id: string
  title: string
  content: string
  keywords: string[]
  category?: string
  sourceUpdatedAt?: number
  reviewAfterDays?: number
  pauseWhenDue?: boolean
}
export type DocumentEntry = Article & {
  entityId?: string
  liveRevision?: string
  updatedAt: number
  publishedAt?: number
  freshnessAt?: number
  verifiedAt?: number
  modified: boolean
  revision?: string
  live?: Article
}
export type Match = {
  id: string
  entityId?: string
  liveRevision?: string
  title: string
  scope: KnowledgeScope
  passage: string
  // One-based paragraph, [start, end) UTF-16 offsets in the live article.
  location?: { headings: string[]; paragraph: number; start: number; end: number; partial: boolean }
  score: number
  publishedAt?: number
  freshnessAt?: number
  verifiedAt?: number
  sourceUpdatedAt?: number
  reviewAfterDays?: number
  freshnessDays?: number
  freshnessPenalty?: number
  rankScore?: number
  retrieval?: RecallRank
  semantic?: { model: 'local' | 'private'; cosine: number }
  pauseAt?: number
}
export type LibraryView = {
  providers?: string[]
  providerIssue?: boolean
  indexVersion?: string
  tenant: DocumentEntry[]
  platform: DocumentEntry[]
  tokenActive: boolean
  canManagePlatform: boolean
}
// Operational diagnostics never include paused answers as candidate passages.
export type PausedMatch = Pick<Match, 'id' | 'entityId' | 'liveRevision' | 'title' | 'scope'> & {
  freshnessAt: number
  reviewAfterDays: number
  freshnessDays: number
}
export type EvidenceCheck = {
  verdict: 'supported' | 'conflict' | 'insufficient' | 'review'
  reason?: 'scope' | 'ambiguous' | 'paused' | 'partial' | 'coverage'
  supported: number
  total: number
  claims: {
    text: string
    status: 'supported' | 'conflict' | 'insufficient' | 'action' | 'sensitive'
    evidence: { hit: number; quote: string; relation: 'supports' | 'contradicts' }[]
  }[]
  truncated: boolean
}
export type KnowledgeReference = {
  // [answerStart, answerEnd) selects this document's text in the task answer.
  answerStart?: number
  answerEnd?: number
  scope: KnowledgeScope
  id: string
  entityId?: string
  liveRevision?: string
  title: string
  paragraph?: number
  headings?: string[]
  start?: number
  end?: number
  graph?: GraphCandidate
}
export type CustomerContext = {
  entities?: { name: string; kind: 'order' | 'product'; ambiguous: boolean }[]
  topics: { label: string; hits: number[]; status: 'covered' | 'missing' | 'conflict' | 'review' }[]
  covered: number
  total: number
  expanded: number
  truncated: boolean
}
export type SearchExplanation = {
  context?: CustomerContext
  evidence?: EvidenceCheck
  recall?: RecallTrace
  external?: ExternalRecall
  semanticReview?: boolean
  semanticStatus?: Record<KnowledgeScope, 'local' | 'private' | 'disabled' | 'unavailable' | 'capacity'>
  feeQuery?: true
  feeIssue?: 'scope' | 'conflict'
  matchedAlias?: string
  indexVersion?: string
  hits: Match[]
  paused: PausedMatch[]
  pausedCount: number
  evaluatedAt: number
}

// Only manually authored node names and IDs. No article text or descriptions.
export type GraphCandidate = {
  entityId: string
  seed?: string
  anchor?: string
  via?: string
  // One flag per relation, true when traversing target to origin.
  reverse?: boolean[]
  relations: string[]
  truncated?: boolean
  ambiguous?: boolean
}
export type RecallRank = {
  lexical?: number
  vector?: number
  cosine?: number
  vectorConflict?: boolean
  exactOverflow?: boolean
  graph?: GraphCandidate
  exact?: boolean
  fusion: number
  final: number
}
export type RecallTrace = {
  stages: { lexicalMs: number; vectorMs: number; graphMs: number; rerankMs: number }
  lexical: number
  vector: number
  graph: number
  merged: number
  elapsedMs: number
  restricted?: 'alias' | 'paused'
}
export type ProviderPassage = {
  provider: string
  title: string
  passage: string
  score?: number
  relevance?: number
}
export type ExternalRecall = {
  hits: ProviderPassage[]
  failed: string[]
  elapsedMs: number
  rerank: 'local' | 'remote' | 'fallback'
}
