import { readFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { ExternalRecall, ProviderPassage } from '../knowledge.ts'
import { knowledgeProviders, type ExternalPassage } from './knowledgeProviders.ts'
import { postKnowledge, endpoint, credential, env } from './knowledgeEndpoint.ts'
import { normalize, knowledgeTopic, terms, knowledgeAlias, unconfirmedAnswer } from './knowledgeQuery.ts'
import { createReplyGuard, redactPII } from './turnSafety.ts'

const config = z.strictObject({
  url: endpoint,
  model: z.string().trim().min(1).max(128),
  apiKeyEnv: env.optional(),
  timeoutMs: z.int().min(50).max(3000).default(600),
  live: z
    .strictObject({
      sources: z.array(z.string()).min(1).max(4),
      minScore: z.number().min(0).max(1),
      margin: z.number().min(0).max(1),
    })
    .optional(),
})
function load(dir: string) {
  try {
    const file = join(dir, 'knowledge-rerank.json')
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 16384) return null
    return config.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null
  }
}

// Provider scores are on incompatible scales. Prefer title and passage
// agreement, then rank within the source. Keep the best duplicate only.
function shortlist(query: string, hits: ExternalPassage[]) {
  const key = terms(knowledgeTopic(query), true)
  const grams = new Set<string>()
  for (let i = 1; i < key.length; i++) grams.add(key.slice(i - 1, i + 1))
  const positions = new Map<string, number>()
  const pool = new Map<string, { hit: ProviderPassage; weight: number }>()
  for (const { provider, title, passage, score } of hits) {
    const position = (positions.get(provider) ?? 0) + 1
    positions.set(provider, position)
    const body = normalize(passage),
      header = normalize(title)
    if (!body) continue
    let overlap = 0
    for (const gram of grams) if (header.includes(gram) || body.includes(gram)) overlap++
    const weight = (header === key ? 2 : 0) + overlap / Math.max(1, grams.size) + 0.25 / position
    // Only deduplicate text with exactly the same qualifiers and punctuation.
    const identity = passage.trim()
    if ((pool.get(identity)?.weight ?? -1) < weight)
      pool.set(identity, { hit: { provider, title, passage, score }, weight })
  }
  return [...pool.values()]
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 12)
    .map((row) => row.hit)
}
function ordered(data: unknown, hits: ProviderPassage[]) {
  const rows = z
    .object({
      results: z
        .array(
          z.object({
            index: z
              .int()
              .min(0)
              .max(hits.length - 1),
            relevance_score: z.number().min(0).max(1),
          }),
        )
        .length(hits.length),
    })
    .parse(data).results
  if (new Set(rows.map((r) => r.index)).size !== hits.length) throw Error('Incomplete rerank')
  return rows
    .sort((a, b) => b.relevance_score - a.relevance_score || a.index - b.index)
    .map((r) => ({ ...hits[r.index], relevance: r.relevance_score }))
}

export function externalKnowledge(dir: string) {
  const providers = knowledgeProviders(dir)
  const settings = load(dir)
  const live = settings?.live
  const valid = !live || live.sources.every((name) => providers.liveNames.includes(name))
  const enabled = providers.available && settings !== null && valid
  // A restarted workspace may have different sources, endpoints or thresholds.
  // An audit record alone cannot authorize a new delivery under that policy.
  const issued = new WeakSet<object>()
  function isCurrent(evidence: { at?: number }) {
    if (!issued.has(evidence) || !evidence.at) return false
    const age = Date.now() - evidence.at
    return age >= 0 && age <= 30000
  }
  let inFlight = 0
  async function search(
    text: string,
    signal: AbortSignal,
    allowed?: readonly string[],
    current?: () => boolean,
  ): Promise<ExternalRecall> {
    const start = performance.now()
    const query = redactPII(text)
    const found = await providers.search(text, signal, allowed)
    let hits = shortlist(query, found.hits)
    let rerank: ExternalRecall['rerank'] = settings === null ? 'fallback' : 'local'
    if (settings && hits.length && (!current || current())) {
      rerank = 'fallback'
      if (inFlight < 4) {
        inFlight++
        try {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(settings.timeoutMs)])
          const headers: Record<string, string> = {}
          if (settings.apiKeyEnv) headers.Authorization = 'Bearer ' + credential(settings.apiKeyEnv)
          const response = await postKnowledge(
            settings.url,
            headers,
            {
              model: settings.model,
              query,
              top_n: hits.length,
              documents: hits.map((h) => h.title + '\n' + h.passage),
            },
            deadline,
          )
          deadline.throwIfAborted()
          hits = ordered(response, hits)
          rerank = 'remote'
        } catch {
          signal.throwIfAborted()
        } finally {
          inFlight--
        }
      }
    }
    signal.throwIfAborted()
    return {
      hits: hits.slice(0, 8),
      failed: found.failed,
      rerank,
      elapsedMs: Math.round(performance.now() - start),
    }
  }
  async function answer(
    text: string,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<import('./knowledgeQuery.ts').ExternalResult | undefined> {
    if (!live || !enabled || knowledgeAlias(terms(knowledgeTopic(text), true))) return
    const { hits, failed, rerank, elapsedMs } = await search(text, signal, live.sources, current)
    const [first, second] = hits
    const audit = { rerank, elapsedMs, candidates: hits.length, failed: failed.length }
    // No partial, ambiguous, truncated or unscored response is authoritative.
    // Network results cannot declare a completed business transaction.
    if (
      !first ||
      failed.length ||
      rerank !== 'remote' ||
      first.relevance === undefined ||
      first.relevance < live.minScore ||
      (second && first.relevance - (second.relevance ?? 1) <= live.margin) ||
      first.passage.length > 680 ||
      /(?:\.\.\.|…)|^[\[{<]/.test(first.passage) ||
      ['action', 'sensitive'].includes(createReplyGuard({ evidence: () => [] }).verify(first.passage))
    ) {
      return { message: unconfirmedAnswer, knowledgeNeedsReview: true, external: audit }
    }
    const external = {
      ...audit,
      provider: first.provider,
      title: first.title,
      relevance: first.relevance,
      at: Date.now(),
    }
    issued.add(external)
    return { message: first.passage, external }
  }
  return {
    names: providers.names,
    available: enabled,
    search,
    answer: enabled && live ? Object.assign(answer, { isCurrent }) : undefined,
  }
}
