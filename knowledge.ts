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
export type SearchExplanation = {
  recall?: RecallTrace
  external?: ExternalRecall
  semanticReview?: boolean
  semanticStatus?: Record<KnowledgeScope, 'local' | 'private' | 'disabled' | 'unavailable' | 'capacity'>
  matchedAlias?: string
  indexVersion?: string
  hits: Match[]
  paused: PausedMatch[]
  pausedCount: number
  evaluatedAt: number
}

// Paths carry IDs, never article text. Only a live publication can supply a passage.
export type GraphCandidate = {
  entityId: string
  seed?: string
  anchor?: string
  relations: string[]
  truncated?: boolean
  ambiguous?: boolean
}
export type RecallRank = {
  lexical?: number
  vector?: number
  cosine?: number
  vectorConflict?: boolean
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
