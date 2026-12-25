import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { credential, endpoint, env, postKnowledge } from './knowledgeEndpoint.ts'
import { detectInjection, redactPII } from './promptSafety.ts'

export type ExternalPassage = {
  provider: string
  id: string
  title: string
  passage: string
  // Original provider scale. Neither a confidence probability nor comparable across sources.
  score?: number
}
const common = {
  name: z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,39}$/u),
  limit: z.int().min(1).max(8).default(5),
  timeoutMs: z.int().min(50).max(5000).default(1200),
}
const provider = z.discriminatedUnion('kind', [
  z.strictObject({
    ...common,
    kind: z.literal('ima'),
    knowledgeBaseId: z.string().trim().min(1).max(256),
    clientIdEnv: env,
    apiKeyEnv: env,
  }),
  z.strictObject({
    ...common,
    kind: z.literal('dify'),
    datasetId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    apiKeyEnv: env,
    url: endpoint.default('https://api.dify.ai/v1'),
  }),
  z.strictObject({ ...common, kind: z.literal('http'), url: endpoint, apiKeyEnv: env.optional() }),
])
type Provider = z.infer<typeof provider>
const config = z.strictObject({ providers: z.array(provider).max(4) })

function load(dir: string) {
  const file = join(dir, 'knowledge-providers.json')
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 32768) return
    const { providers } = config.parse(JSON.parse(readFileSync(file, 'utf8')))
    if (new Set(providers.map((p) => p.name)).size !== providers.length) return
    return providers
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
  }
}

function request(p: Provider, query: string) {
  if (p.kind === 'ima') {
    const headers = {
      'ima-openapi-clientid': credential(p.clientIdEnv),
      'ima-openapi-apikey': credential(p.apiKeyEnv),
    }
    return {
      url: 'https://ima.qq.com/openapi/wiki/v1/search_knowledge',
      headers,
      secrets: Object.values(headers),
      body: { knowledge_base_id: p.knowledgeBaseId, query, cursor: '' },
    }
  }
  const secrets = p.apiKeyEnv ? [credential(p.apiKeyEnv)] : []
  const headers: Record<string, string> = secrets.length ? { Authorization: 'Bearer ' + secrets[0] } : {}
  if (p.kind === 'dify') {
    // Omitting retrieval_model preserves the dataset's method, thresholds and reranker.
    return {
      url: p.url.replace(/\/$/, '') + '/datasets/' + p.datasetId + '/retrieve',
      headers,
      secrets,
      body: { query },
    }
  }
  return { url: p.url, headers, secrets, body: { query, limit: p.limit } }
}

type Row = Record<string, unknown>
function record(data: unknown): Row {
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Row) : {}
}
function rows(p: Provider, data: Row) {
  const items =
    p.kind === 'ima'
      ? data.code === 0 && record(data.data).info_list
      : p.kind === 'dify'
        ? data.records
        : data.hits
  if (!Array.isArray(items)) throw Error('Invalid knowledge result')
  return items.slice(0, p.limit).map(record)
}

function fields(p: Provider, item: Row) {
  if (p.kind === 'ima') {
    // Search also returns folders and title-only matches. Never follow a
    // result's download URL or treat its title as a passage.
    if (
      typeof item.media_id !== 'string' ||
      !item.media_id ||
      (item.knowledge_base_id && item.knowledge_base_id !== p.knowledgeBaseId)
    )
      return
    return { id: item.media_id, title: item.title, passage: item.highlight_content, score: undefined }
  }
  if (p.kind === 'dify') {
    if (item.segment != null) {
      const seg = record(item.segment)
      if (seg.enabled === false || seg.disabled_at || (seg.dataset_id && seg.dataset_id !== p.datasetId))
        return
      const passage =
        typeof seg.content === 'string' && typeof seg.answer === 'string' && seg.answer.trim()
          ? seg.content + '\n' + seg.answer
          : seg.content
      return { id: seg.id, title: record(seg.document).name, passage, score: item.score }
    }
    return { id: record(item.metadata).id, title: item.title, passage: item.content, score: item.score }
  }
  return { id: item.id, title: item.title, passage: item.passage, score: item.score }
}

function parse(p: Provider, data: Row, secrets: string[]) {
  const out = new Map<string, ExternalPassage>()
  for (const item of rows(p, data)) {
    const row = fields(p, item)
    if (!row || typeof row.title !== 'string' || typeof row.passage !== 'string') continue
    if (row.title.length > 300 || row.passage.length > 4000) continue
    const strip = (s: string) => s.replace(/<\/?(?:em|mark|b)>/gi, '').trim()
    const title = strip(row.title),
      passage = strip(row.passage)
    if (!title || !passage || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(title + passage)) continue
    if (
      secrets.some((s) => title.includes(s) || passage.includes(s)) ||
      detectInjection(title + '\n' + passage)
    )
      continue
    const sourceId = row.id
    const id =
      typeof sourceId === 'string' &&
      /^[A-Za-z0-9._-]{1,128}$/.test(sourceId) &&
      !secrets.some((s) => sourceId.includes(s)) &&
      redactPII(sourceId) === sourceId
        ? sourceId
        : createHash('sha256')
            .update(JSON.stringify([title, passage]))
            .digest('hex')
    if (!out.has(id))
      out.set(id, {
        provider: p.name,
        id,
        title: redactPII(title),
        passage: redactPII(passage),
        ...(typeof row.score === 'number' && Number.isFinite(row.score) && { score: row.score }),
      })
  }
  return [...out.values()]
}

async function searchOne(p: Provider, query: string, signal: AbortSignal) {
  const { url, headers, body, secrets } = request(p, query)
  return parse(p, record(await postKnowledge(url, headers, body, signal)), secrets)
}

// A fixed, server-owned registry per tenant. No per-user endpoints, query cache,
// retries, paging or secondary calls. Partial failures retain healthy sources.
export function knowledgeProviders(dir: string) {
  const loaded = load(dir)
  const providers = loaded ?? []
  const names = providers.map((p) => p.name)
  const active = new Map<Provider, number>()
  return {
    names,
    // ima's highlights do not establish that conditions before or after
    // the hit were retained. They are useful for staff review only.
    liveNames: providers.filter((p) => p.kind !== 'ima').map((p) => p.name),
    available: loaded !== undefined,
    async search(
      raw: string,
      signal: AbortSignal,
      allowed?: readonly string[],
    ): Promise<{ hits: ExternalPassage[]; failed: string[] }> {
      signal.throwIfAborted()
      const selected = allowed === undefined ? providers : providers.filter((p) => allowed.includes(p.name))
      if (!selected.length || raw.length > 250 || !raw.trim() || detectInjection(raw))
        return { hits: [], failed: [] }
      const query = redactPII(raw.trim())
      const results = await Promise.all(
        selected.map(async (p) => {
          if ((active.get(p) ?? 0) >= 4) return
          active.set(p, (active.get(p) ?? 0) + 1)
          try {
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(p.timeoutMs)])
            const hits = await searchOne(p, query, deadline)
            deadline.throwIfAborted()
            return hits
          } catch {
            return
          } finally {
            active.set(p, active.get(p)! - 1)
          }
        }),
      )
      signal.throwIfAborted()
      return {
        hits: results.flatMap((h) => h ?? []),
        failed: selected.filter((_, i) => !results[i]).map((p) => p.name),
      }
    },
  }
}
