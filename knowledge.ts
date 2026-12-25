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
  semantic?: { model: 'local' | 'private'; cosine: number }
}
export type LibraryView = {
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
  semanticReview?: boolean
  semanticStatus?: Record<KnowledgeScope, 'local' | 'private' | 'disabled' | 'unavailable' | 'capacity'>
  matchedAlias?: string
  indexVersion?: string
  hits: Match[]
  paused: PausedMatch[]
  pausedCount: number
  evaluatedAt: number
}
