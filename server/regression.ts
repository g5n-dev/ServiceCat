import { isSqliteBusy } from './sqliteError.ts'
import { digest } from './phrases.ts'
import { readTurnHistory } from './turnHistory.ts'
import { prepareEvaluations } from './evaluationContext.ts'
import { branchSchema, replayBranch } from './branchReplay.ts'
import { replayRequests, staleReplay as stale } from './replayRequest.ts'
import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import type { EvidenceRun } from '../evidence.ts'
import { sequenceSeparator, validSequence, type Evaluation } from '../routing.ts'
import { encodeSandbox, sandboxSchema } from './sandbox.ts'
import type { openStore } from './store.ts'

const key = z.string().trim().min(1).max(128)
const selection = z.strictObject({
  agentId: key,
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('evidence'), run: key.max(64), revision: z.uuid() }),
    z.strictObject({ kind: z.literal('turn'), sessionId: key }),
  ]),
  rows: z
    .array(
      z.strictObject({
        id: key,
        text: z.string().trim().min(1).max(12000),
        expected: z.string().trim().refine(validSequence),
      }),
    )
    .min(1)
    .max(30),
})
const rehearsal = selection.extend({ sandbox: sandboxSchema })
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const collection = selection
  .extend({
    expectedVersion: z.int().nonnegative().optional(),
    replayVersion: revision.optional(),
    rehearsalVersion: revision.optional(),
  })
  .refine((input) => !input.rehearsalVersion || (input.replayVersion && input.expectedVersion !== undefined))

// Rehearsal cannot fall through to a formal run. Only the reviewed text,
// expected route and source identifiers can enter the suite, never tool mocks.
export function regressionRoutes(
  store: ReturnType<typeof openStore>,
  evidence: {
    readRun: (name: string) => EvidenceRun | undefined
    currentRun: (key: string, revision: string) => boolean
  },
  sessionGuard: Parameters<typeof replayRequests>[1],
  knowledgeRead: Parameters<typeof replayRequests>[2],
) {
  const router = Router()
  const { state } = store
  function resolve({ agentId, source, rows }: z.infer<typeof selection>) {
    if (!state.agents.some((a) => a.id === agentId && a.enabled)) return
    const known = new Set([...state.rules.map((rule) => rule.type), 'unknown'])
    const ids = new Set(rows.map((row) => row.id))
    if (
      ids.size !== rows.length ||
      rows.some((row) => row.expected.split(sequenceSeparator).some((type) => !known.has(type)))
    )
      return
    if (source.kind === 'evidence') {
      const batch = evidence.readRun(source.run)
      if (!batch || batch.revision !== source.revision) return
      const samples = new Set(
        batch.samples
          .filter(({ data }) => data.userText?.trim() || data.reference?.trim() || data.transcript?.trim())
          .map((s) => s.id),
      )
      if (rows.some((row) => !samples.has(row.id))) return
      return rows.map((row) => ({
        ...row,
        agentId,
        origin: { kind: 'evidence' as const, runId: batch.id, revision: batch.revision, sampleId: row.id },
      }))
    }
    const session = store.getSession(source.sessionId)
    if (
      !session ||
      rows.length !== 1 ||
      !session.messages.some((m) => m.role === 'user' && m.id === rows[0].id && m.text.trim()) ||
      session.pendingReply?.turnId === rows[0].id ||
      session.messages.some((m) => m.turnId === rows[0].id && m.streaming)
    )
      return
    return rows.map((row) => ({
      ...row,
      agentId,
      origin: { kind: 'turn' as const, sessionId: session.id, messageId: row.id },
    }))
  }
  // The reviewed label, row order and original prefix all matter. A future
  // turn is outside the projection. Neither attachment payloads nor mock
  // responses enter this optimistic concurrency check or the saved suite.
  function rehearsalStamp(
    { agentId, source, rows }: z.infer<typeof selection>,
    knowledgeVersion: string,
    read = readTurnHistory,
  ) {
    const session = source.kind === 'turn' ? store.getSession(source.sessionId) : undefined
    const history = session && [
      session.agentId,
      session.channel,
      session.phone?.direction,
      read(session, rows[0].id),
    ]
    return digest([agentId, source, rows, history, state.workspaceHistory?.[0]?.seq ?? 0, knowledgeVersion])
  }
  const respond = replayRequests(state, sessionGuard, knowledgeRead)
  router.post('/branch', async (req, res) => {
    const input = branchSchema.parse(req.body)
    const session = store.getSession(input.sessionId)
    if (!session) return res.status(409).json(stale)
    return respond(
      req,
      res,
      async ({ signal, knowledge, checkpoint, readHistory }) => {
        const report = await replayBranch(state, session, input, knowledge, signal, checkpoint, readHistory)
        return report && { body: Buffer.from(JSON.stringify(report)) }
      },
      () => store.getSession(input.sessionId) === session,
    )
  })
  router.post('/rehearse', async (req, res) => {
    const data = rehearsal.parse(req.body)
    const { source } = data
    return respond(
      req,
      res,
      async ({ signal, knowledge, checkpoint, readHistory, compress }) => {
        const evaluations = resolve(data)
        if (!evaluations) return
        const rehearsalVersion = rehearsalStamp(data, knowledge.version, readHistory)
        const report = await encodeSandbox(
          { ...state, evaluations },
          data.sandbox,
          knowledge.search,
          signal,
          checkpoint,
          readHistory,
          compress,
        )
        return { ...report, rehearsalVersion }
      },
      source.kind === 'evidence' ? () => evidence.currentRun(source.run, source.revision) : undefined,
    )
  })
  // Route the presence of a sandbox explicitly. Invalid mocks must never
  // fall back to a persisted formal evaluation in the configuration router.
  router.post('/run', async (req, res, next) => {
    if (!Object.hasOwn(req.body ?? {}, 'sandbox')) return next()
    const { sandbox } = z.strictObject({ sandbox: sandboxSchema }).parse(req.body)
    return respond(req, res, ({ signal, knowledge, checkpoint, readHistory, compress }) =>
      encodeSandbox(state, sandbox, knowledge.search, signal, checkpoint, readHistory, compress),
    )
  })
  router.post('/collect', (req, res) => {
    const input = collection.parse(req.body)
    const active = sessionGuard(req)
    let drafts
    try {
      drafts = resolve(input)
    } catch (error) {
      if (isSqliteBusy(error)) return res.status(409).json(stale)
      throw error
    }
    if (!drafts) return res.status(409).json(stale)
    if (
      input.rehearsalVersion &&
      (!input.replayVersion || input.rehearsalVersion !== rehearsalStamp(input, input.replayVersion))
    )
      return res.status(409).json(stale)
    // Two identical slot answers can resume different business requests.
    // Edited inputs and imported evidence retain single-turn deduplication.
    const prepare = prepareEvaluations(state)
    function identity(item: Evaluation) {
      const { sessionId, messageId, contextError } = prepare(item)
      if (contextError) return
      return JSON.stringify([sessionId, messageId, item.text.trim()])
    }
    const existing = new Map<string, Evaluation>()
    const texts = new Set(drafts.map((row) => row.text))
    for (const e of state.evaluations) {
      if (e.agentId !== input.agentId || !texts.has(e.text.trim())) continue
      const key = identity(e)
      if (key) existing.set(key, e)
    }
    const additions: Evaluation[] = []
    const ids = new Set<string>()
    for (const row of drafts) {
      const key = identity(row)
      if (!key) return res.status(409).json(stale)
      const saved = existing.get(key)
      if (saved && saved.expected !== row.expected)
        return res.status(409).json({ error: '同一智能体的相同原话已有不同预期，请核对后再加入。' })
      if (saved) ids.add(saved.id)
      else {
        const entry = { ...row, id: randomUUID() }
        additions.push(entry)
        ids.add(entry.id)
        existing.set(key, entry)
      }
    }
    // An always-focused tenant may never receive the platform's withdrawal
    // event. Check the reviewed snapshot again before committing. Legacy
    // direct collection has no rehearsal version and retains its contract.
    if (
      input.expectedVersion !== undefined &&
      input.expectedVersion !== (state.workspaceHistory?.[0]?.seq ?? 0)
    )
      return res.status(409).json(stale)
    if (input.replayVersion) {
      const outdated = { error: '知识库已更新，请重新运行。' }
      try {
        const read = knowledgeRead()
        if (read.version !== input.replayVersion || !read.current()) return res.status(409).json(outdated)
      } catch (error) {
        if (isSqliteBusy(error)) return res.status(409).json(outdated)
        throw error
      }
    }
    // Even without an await, a peer process may change the issuing login
    // or import while existing evaluations are being matched.
    try {
      const { source } = input
      if (source.kind === 'evidence' && !evidence.currentRun(source.run, source.revision))
        return res.status(409).json(stale)
      if (!active()) return res.status(403).json({ error: '没有此操作的权限' })
    } catch (error) {
      if (isSqliteBusy(error)) return res.status(409).json(stale)
      throw error
    }
    if (additions.length)
      store.commitConfig(() => {
        state.evaluations = [...state.evaluations, ...additions]
        store.emit('config.evaluations.collected', '', {
          operator: res.locals.user.name,
          count: additions.length,
        })
      })
    res.json({ ids: [...ids], added: additions.length, skipped: drafts.length - additions.length })
  })
  return router
}
