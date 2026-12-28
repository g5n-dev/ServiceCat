import { timingSafeEqual } from 'node:crypto'
import { isSqliteBusy } from './sqliteError.ts'
import { Router, type RequestHandler } from 'express'
import { z } from 'zod'
import type { KnowledgeScope, Match, PausedMatch, SearchExplanation } from '../knowledge.ts'
import type { openStore } from './store.ts'
import { staleReplay } from './replayRequest.ts'
import { feeEvidence } from './feeEvidence.ts'
import { rank } from './knowledgeIndex.ts'
import { check } from './check.ts'
import { customerContext, compoundPolicy } from './customerContext.ts'
import {
  rejectedTopic,
  knowledgeTopic,
  requiresSemanticReview,
  type ResolvedKnowledge,
  type PauseCheck,
  type LookupStatus,
} from './knowledgeQuery.ts'
import { knowledgeGraph } from './knowledgeGraph.ts'
import { externalKnowledge } from './knowledgeExternal.ts'
import { recallKnowledge } from './knowledgeRecall.ts'
import { ontology } from './ontology.ts'
import { digest, library } from './knowledgeLibrary.ts'
export { library } from './knowledgeLibrary.ts'

const key = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/)
const fields = z.object({
  title: z.string().trim().min(1).max(100),
  category: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^\x00-\x1f\x7f]+$/)
    .optional(),
  content: z.string().trim().min(1).max(60000),
  keywords: z.array(z.string().trim().min(2).max(64)).max(30).default([]),
  sourceUpdatedAt: z
    .number()
    .int()
    .positive()
    .refine((at) => at <= Date.now())
    .optional(),
  reviewAfterDays: z.number().int().min(1).max(3650).optional(),
  pauseWhenDue: z.boolean().optional(),
})
const batch = z
  .object({
    documents: z
      .array(fields.extend({ id: key }).strict())
      .min(1)
      .max(100),
  })
  .strict()
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const review = z
  .object({
    items: z
      .array(z.object({ id: key, revision }).strict())
      .min(1)
      .max(100),
  })
  .strict()
const conflict = '知识内容已变更，请重新打开并核对最新版本。'
type Library = ReturnType<typeof library>
async function pull(url: string, token?: string) {
  const target = new URL(url)
  check(
    !target.username &&
      !target.password &&
      !target.hash &&
      !target.search &&
      (target.protocol === 'https:' ||
        (target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname))),
    '需要 HTTPS 或本机 HTTP，地址中不可包含凭证或查询参数',
  )
  const response = await fetch(target, {
    method: 'GET',
    redirect: 'error',
    headers: { Accept: 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    signal: AbortSignal.timeout(10000),
  }).catch(() => {
    throw new Error('读取企业接口失败，请检查连接与授权')
  })
  check(response.ok && response.body, '企业接口未返回数据')
  const parts: Buffer[] = []
  let total = 0
  for await (const part of response.body) {
    total += part.byteLength
    check(total <= 4000000, '单次同步最多 4 MB')
    parts.push(Buffer.from(part))
  }
  return batch.parse(JSON.parse(Buffer.concat(parts).toString('utf8')))
}
export function knowledgeService(
  dir: string,
  shared: Library,
  platform: boolean,
  store: ReturnType<typeof openStore>,
) {
  const local = library(dir, 'tenant')
  const remote = externalKnowledge(dir)
  const closing = new AbortController()
  const router = Router()
  let closed = false
  const indexVersion = (tenant: number, platform: number) =>
    digest(
      JSON.stringify([
        dir,
        tenant,
        platform,
        local.semanticRevision,
        shared.semanticRevision,
        relations.version(),
      ]),
    ).toString('hex')
  // Do not refresh SQLite or recreate a vector index for every sub-question.
  // Nothing here can await or retain the publication snapshot between turns.
  function snapshot(now: number) {
    const tenant = local.snapshot(),
      platform = shared.snapshot()
    return (text: string, flags: PauseCheck = { found: false }, explain = false) => {
      const fee = feeEvidence(text, store.state.rules)
      if (!fee)
        return {
          ...recallKnowledge(text, now, flags, tenant, platform, relations, explain),
          feeQuery: undefined,
          feeIssue: undefined,
        }
      // Validate the full service and audience across both catalogs before
      // truncating the results. Vector neighbours cannot establish a price.
      const matches = [tenant, platform].flatMap((index) =>
        index.search(text, now, flags, false, 5, undefined, fee),
      )
      if (fee.conflict && 'found' in flags) flags.feeConflict = true
      const hits = fee.conflict ? [] : matches.sort((a, b) => rank(b) - rank(a)).slice(0, 8)
      return {
        hits,
        matchedAlias: undefined,
        recall: undefined,
        feeQuery: true as const,
        feeIssue: hits.length ? undefined : fee.conflict ? ('conflict' as const) : ('scope' as const),
      }
    }
  }
  function search(text: string, now = Date.now(), paused?: PauseCheck) {
    const { query } = relations.identify(text)
    return snapshot(now)(query, paused).hits
  }
  function evaluate(text: string, answer?: string, report?: Map<string, PausedMatch>, now = Date.now()) {
    const all = relations.identify(text)
    const query = all.query
    const meaning = rejectedTopic.test(text) ? relations.identify(knowledgeTopic(text)) : all
    if (all.privateOrder || all.ambiguous) meaning.privateOrder = true
    const lookup = snapshot(now)
    const paused = report ?? { found: false }
    const initial = lookup(query, paused, !!report)
    const restricted = paused instanceof Map ? paused.size > 0 : paused.found
    const inspect = (part: string) => {
      // Splitting the service from its audience would lose the price scope.
      if (initial.feeQuery) return { hits: initial.hits, paused: restricted }
      const check = report ? new Map<string, PausedMatch>() : { found: false }
      const { hits } = lookup(part, check)
      if (check instanceof Map) {
        for (const [key, value] of check) report!.set(key, value)
        return { hits, paused: check.size > 0 }
      }
      return { hits, paused: check.found }
    }
    const draft = answer && relations.identify(answer)
    const hidden = draft && (draft.privateOrder || draft.ambiguous)
    const result = customerContext(
      query,
      initial.hits,
      inspect,
      hidden ? undefined : answer,
      restricted,
      meaning,
      relations.subject,
    )
    if (hidden)
      result.evidence = {
        verdict: 'review',
        supported: 0,
        total: 1,
        truncated: false,
        claims: [{ text: '', status: 'sensitive', evidence: [] }],
      }
    return { initial, result, meaning, restricted }
  }
  function resolve(
    text: string,
    observe?: (hits: Match[], paused: boolean) => void,
    now = Date.now(),
  ): ResolvedKnowledge {
    const { initial, result, meaning, restricted } = evaluate(text, undefined, undefined, now)
    observe?.(initial.hits, restricted)
    if (initial.feeQuery) {
      const hit = meaning.ambiguous ? undefined : initial.hits[0]
      return {
        hit,
        semanticReview: false,
        needsReview: !hit && (meaning.ambiguous || restricted || initial.feeIssue === 'conflict'),
        localOnly: true,
      }
    }
    const { selected, proposal, evidence, multiple } = result
    const semanticReview = requiresSemanticReview(initial.hits)
    if (!multiple && !meaning.ambiguous && (!initial.hits.length || semanticReview))
      return { semanticReview, needsReview: semanticReview || restricted, localOnly: meaning.privateOrder }
    // Preserve verbatim single-source FAQs. Composing several passages
    // additionally requires every claim and every question to pass.
    const unsafe = multiple
      ? evidence.verdict !== 'supported'
      : meaning.ambiguous ||
        evidence.verdict === 'conflict' ||
        evidence.truncated ||
        result.context.truncated ||
        (!!selected[0]?.location?.headings.length && evidence.verdict !== 'supported') ||
        evidence.reason === 'scope' ||
        selected[0]?.location?.partial ||
        evidence.claims.some(
          (c) => c.status === 'sensitive' || c.status === 'action' || c.status === 'conflict',
        )
    if (unsafe || !selected.length) return { semanticReview: false, needsReview: true, evidenceReview: true }
    const first = selected[0]
    if (!multiple) return { hit: first, semanticReview: false, needsReview: false }
    return {
      hit: {
        ...first,
        location: undefined,
        passage: proposal,
        title: [...new Set(selected.map((h) => h.title))].join(' · '),
      },
      semanticReview: false,
      needsReview: false,
      sources: selected,
    }
  }
  function promptFilter(now = Date.now()) {
    const tenant = local.promptFilter()
    const platform = shared.promptFilter()
    return {
      canStream: tenant.canStream && platform.canStream,
      filterCopies: (text: string) => platform.filterCopies(tenant.filterCopies(text, now), now),
      isCurrent(scope: KnowledgeScope, entityId: string, revision: string) {
        return (scope === 'tenant' ? tenant : platform).isCurrent(entityId, revision, now)
      },
    }
  }
  function audit(action: string, scope: KnowledgeScope, operator: string, count = 1, ids?: string[]) {
    store.emit('knowledge.' + action, '', { scope, operator, count, ids })
    store.save()
  }
  const sync: RequestHandler = (req, res) => {
    const token = local.hash()
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') || '')
    if (!match || !token || !timingSafeEqual(token, digest(match[1]))) {
      res.status(401).json({ error: '此租户未授权知识同步' })
      return
    }
    const { documents } = batch.parse(req.body)
    local.save(documents, false)
    audit('sync', 'tenant', '企业接口', documents.length)
    res.json({ drafts: documents.length })
  }
  router.use((_req, res, next) => {
    if (!['admin', 'operator'].includes(res.locals.user.role)) {
      res.status(403).json({ error: '没有此操作的权限' })
      return
    }
    next()
  })
  const graph = ontology(local.db, store.state, local.catalog, shared.catalog, (operator, id) =>
    audit('ontology', 'tenant', operator, 1, [id]),
  )
  const relations = knowledgeGraph(local.db)
  shared.removed.add(graph.detach)
  router.use('/ontology', graph.router)
  router.get('/review-document', (req, res) => {
    const { scope, nodeId, nodeRevision } = z
      .strictObject({
        scope: z.enum(['tenant', 'platform']),
        nodeId: z.string().regex(/^[a-f0-9]{32}$/),
        nodeRevision: revision,
      })
      .parse(req.query)
    const doc = (scope === 'tenant' ? local : shared).reviewDocument(nodeId, nodeRevision)
    res.set('Cache-Control', 'private, no-store')
    if (!doc) return res.status(409).json({ error: '文档已更新或撤回，请重新读取标签后核对。' })
    res.json(doc)
  })
  function replayStamp(now: number) {
    const tenant = local.replaySnapshot(now)
    const platform = shared.replaySnapshot(now)
    const graphVersion = relations.version()
    const version = indexVersion(local.indexVersion, shared.indexVersion)
    // Crossing a suspension boundary invalidates a displayed report even
    // when no publication was edited. Never send document details here.
    const until = Math.min(tenant.until, platform.until)
    return {
      indexVersion: version,
      replayVersion: digest(JSON.stringify([version, until])).toString('hex'),
      current() {
        const at = Date.now()
        return !closed && tenant.current(at) && platform.current(at) && relations.version() === graphVersion
      },
    }
  }
  router.get('/index-version', (_req, res) => {
    res.set('Cache-Control', 'private, no-store')
    try {
      const stamp = replayStamp(Date.now())
      if (!stamp.current()) return res.status(409).json(staleReplay)
      res.json({ indexVersion: stamp.indexVersion, replayVersion: stamp.replayVersion })
    } catch (error) {
      if (isSqliteBusy(error)) return res.status(409).json(staleReplay)
      throw error
    }
  })
  router.get('/', (_req, res) => {
    const canManagePlatform = platform && res.locals.user.role === 'admin'
    const tenant = local.view(true)
    const common = shared.view(canManagePlatform)
    res.json({
      indexVersion: indexVersion(tenant.sequence, common.sequence),
      tenant: tenant.items,
      platform: common.items,
      tokenActive: !!local.hash(),
      canManagePlatform,
      providers: remote.names,
      providerIssue: !remote.available,
    })
  })
  router.post('/search', async (req, res) => {
    const query = z.string().trim().min(1).max(500).parse(req.body.query)
    if (!z.boolean().optional().parse(req.body.explain)) {
      res.json(search(query))
      return
    }
    const answer = z.string().trim().max(2000).optional().parse(req.body.answer)
    let external
    const externalAllowed = () => {
      const id = relations.identify(query)
      return (
        !id.privateOrder &&
        !id.ambiguous &&
        !feeEvidence(id.query, store.state.rules) &&
        !compoundPolicy(query, relations.subject)
      )
    }
    if (z.boolean().optional().parse(req.body.external) && externalAllowed()) {
      // Never let an old result bypass a concurrent suspension. The local
      // snapshot is evaluated at delivery, not before the network round trip.
      const prior = { found: false }
      search(query, Date.now(), prior)
      if (!prior.found) {
        const controller = new AbortController()
        const cancel = () => controller.abort()
        res.once('close', cancel)
        try {
          external = await remote.search(
            query,
            AbortSignal.any([closing.signal, controller.signal]),
            undefined,
            () => {
              if (closed || controller.signal.aborted) return false
              const updated = { found: false }
              search(query, Date.now(), updated)
              return !updated.found && externalAllowed()
            },
          )
        } catch {
          if (controller.signal.aborted) return
          return res.status(503).json({ error: '知识检索不可用' })
        } finally {
          res.off('close', cancel)
        }
      }
    }
    const evaluatedAt = Date.now()
    const paused = new Map<string, PausedMatch>()
    const {
      initial: { hits: primary, matchedAlias, recall, feeQuery, feeIssue },
      result: { hits, context, evidence },
    } = evaluate(query, answer, paused, evaluatedAt)
    const dueAt = (item: PausedMatch) => item.freshnessAt + item.reviewAfterDays * 86400000
    res.json({
      hits,
      ...((context.total || context.entities) && { context }),
      ...((answer || hits.length || evidence.reason === 'ambiguous') && { evidence }),
      matchedAlias,
      recall,
      ...(!paused.size && external && { external }),
      ...(requiresSemanticReview(primary) && { semanticReview: true }),
      semanticStatus: { tenant: local.semanticStatus(), platform: shared.semanticStatus() },
      feeQuery,
      feeIssue,
      indexVersion: indexVersion(local.indexVersion, shared.indexVersion),
      evaluatedAt,
      pausedCount: paused.size,
      paused: [...paused.values()]
        .sort((a, b) => dueAt(a) - dueAt(b) || a.scope.localeCompare(b.scope) || a.id.localeCompare(b.id))
        .slice(0, 8),
    } satisfies SearchExplanation)
  })
  router.post('/import', (req, res) => {
    const { documents } = batch.parse(req.body)
    local.save(documents, false)
    audit('imported', 'tenant', res.locals.user.name, documents.length)
    res.json({ drafts: documents.length })
  })
  router.post('/pull', async (req, res) => {
    if (res.locals.user.role !== 'admin') {
      res.status(403).json({ error: '没有此操作的权限' })
      return
    }
    const { url, token } = z
      .object({ url: z.string().max(2000), token: z.string().trim().max(4096).optional() })
      .strict()
      .parse(req.body)
    const { documents } = await pull(url, token)
    check(!closed, '租户已停用')
    local.save(documents, false)
    audit('pulled', 'tenant', res.locals.user.name, documents.length)
    res.json({ drafts: documents.length })
  })
  router
    .route('/token')
    .post((_req, res) => {
      if (res.locals.user.role !== 'admin') {
        res.status(403).json({ error: '没有此操作的权限' })
        return
      }
      res.json({ token: local.rotate() })
      audit('authorized', 'tenant', res.locals.user.name)
    })
    .delete((_req, res) => {
      if (res.locals.user.role !== 'admin') {
        res.status(403).json({ error: '没有此操作的权限' })
        return
      }
      local.revoke()
      audit('revoked', 'tenant', res.locals.user.name)
      res.json({ ok: true })
    })
  router.post('/:scope/publish', (req, res) => {
    const scope = z.enum(['platform', 'tenant']).parse(req.params.scope)
    if (scope === 'platform' && (!platform || res.locals.user.role !== 'admin')) {
      res.status(403).json({ error: '仅平台管理员可发布平台知识' })
      return
    }
    const { items } = review.parse(req.body)
    const target = scope === 'platform' ? shared : local
    if (!target.release(items)) {
      res.status(409).json({ error: conflict })
      return
    }
    audit(
      'published',
      scope,
      res.locals.user.name,
      items.length,
      items.map((item) => item.id),
    )
    res.json({ published: items.length })
  })
  router.use('/:scope/documents/:id', (req, res, next) => {
    const scope = z.enum(['platform', 'tenant']).parse(req.params.scope)
    if (scope === 'platform' && (!platform || res.locals.user.role !== 'admin')) {
      res.status(403).json({ error: '仅平台管理员可发布平台知识' })
      return
    }
    const target = scope === 'platform' ? shared : local
    const id = key.parse(req.params.id)
    if (req.method === 'POST' && req.path === '/verify') {
      const input = z.strictObject({ revision }).parse(req.body)
      const verifiedAt = target.verify(id, input.revision)
      if (!verifiedAt) {
        res.status(409).json({ error: '知识已变更、未到期或有待发布的草稿，请刷新后重试。' })
        return
      }
      audit('verified', scope, res.locals.user.name, 1, [id])
      res.json({ ok: true, verifiedAt })
      return
    }
    const expected = revision.nullable().optional().parse(req.body?.revision)
    let applied: boolean
    let action = ''
    if (req.method === 'PUT' && req.path === '/') {
      const {
        publish,
        revision: _revision,
        ...article
      } = fields
        .extend({ publish: z.boolean().default(false), revision: revision.nullable().optional() })
        .strict()
        .parse(req.body)
      applied = target.save([{ id, ...article }], publish, expected)
      action = publish ? 'published' : 'saved'
    } else if (req.method === 'POST' && req.path === '/withdraw') {
      applied = target.remove(id, true, expected)
      action = 'withdrawn'
    } else if (req.method === 'DELETE' && req.path === '/') {
      applied = target.remove(id, false, expected)
      action = 'deleted'
    } else return next()
    if (!applied) {
      res.status(409).json({ error: conflict })
      return
    }
    audit(action, scope, res.locals.user.name, 1, [id])
    res.json({ ok: true })
  })
  return {
    router,
    directory: graph.directory,
    externalAnswer: remote.answer,
    sync,
    search: Object.assign(search, { resolve }),
    promptFilter,
    // Every row, including both sides of a branch, evaluates freshness
    // at the same instant. A publication or withdrawal invalidates the run.
    replayRead() {
      const now = Date.now()
      const { replayVersion: version, current } = replayStamp(now)
      // Prefixes recur across samples. Cache only for this read, with the
      // pause bit as well as hits, never an operator's mutable explanation.
      const memo = new Map<string, { hits: Match[]; status: LookupStatus }>()
      const decisions = new Map<string, ResolvedKnowledge>()
      function replaySearch(text: string, _time?: number, paused?: PauseCheck) {
        if (text.length > 512 || (paused && (!('found' in paused) || paused.found || paused.feeConflict)))
          return search(text, now, paused)
        let entry = memo.get(text)
        if (!entry) {
          const check = { found: false }
          const hits = search(text, now, check)
          entry = { hits, status: check }
          if (memo.size < 64) memo.set(text, entry)
        }
        if (paused) Object.assign(paused, entry.status)
        return structuredClone(entry.hits)
      }
      // The diagnostic top hit may be ambiguous, private, or only one part
      // of a compound answer. Replay must use the same evidence gate as live.
      function replayResolve(text: string, observe?: Parameters<typeof resolve>[1]) {
        if (observe || text.length > 512) return resolve(text, observe, now)
        let decision = decisions.get(text)
        if (!decision) {
          decision = resolve(text, undefined, now)
          if (decisions.size < 64) decisions.set(text, decision)
        }
        return structuredClone(decision)
      }
      return {
        version,
        search: Object.assign(replaySearch, { resolve: replayResolve }),
        promptFilter: () => promptFilter(now),
        current,
      }
    },
    close() {
      closed = true
      closing.abort()
      shared.removed.delete(graph.detach)
      local.close()
    },
  }
}
