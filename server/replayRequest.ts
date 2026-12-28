import { encodeCompleteReport, type EncodedReport } from './reportEncoding.ts'
import { isSqliteBusy } from './sqliteError.ts'
import type { Request, Response } from 'express'
import type { Session, State } from '../shared.ts'
import type { KnowledgePrompt, KnowledgeSearch } from './knowledgeQuery.ts'
import { replayCheckpoint } from './replayCheckpoint.ts'
import { readTurnHistory, type HistoryInput } from './turnHistory.ts'

export const staleReplay = { error: '样本、智能体或意图已变化，请刷新来源后重试。' }

type KnowledgeRead = {
  version: string
  current: () => boolean
  search: KnowledgeSearch
  promptFilter: () => KnowledgePrompt
}
export type Replay = {
  compress?: boolean
  signal: AbortSignal
  checkpoint: ReturnType<typeof replayCheckpoint>
  knowledge: KnowledgeRead
  readHistory: typeof readTurnHistory
}

// Configuration transactions replace their top-level fields. Pin just the
// planner inputs, not orders, counters, other conversations or live tasks.
const inputs = [
  'agents',
  'rules',
  'flows',
  'policy',
  'interruption',
  'models',
  'settings',
  'capabilities',
  'connections',
  'evaluations',
  'badCases',
  'workspaceHistory',
] as const

// Compare just the projected fields. The projection is made up of small
// scalar records, with no need to walk prototypes or arbitrary objects.
function sameInput(a: HistoryInput, b: HistoryInput) {
  return (
    a.text === b.text &&
    a.attached === b.attached &&
    a.interrupted === b.interrupted &&
    a.aiResumed === b.aiResumed
  )
}
type History = ReturnType<typeof readTurnHistory>
function sameHistory(a: History, b: History) {
  if (!a || !b) return a === b
  if (a.error !== b.error || !sameInput(a.anchor, b.anchor)) return false
  if (a.error || b.error) return true
  if (a.ordinal !== b.ordinal || a.prefix.length !== b.prefix.length) return false
  for (let i = 0; i < a.prefix.length; i++) {
    if (a.positions[i] !== b.positions[i] || !sameInput(a.prefix[i], b.prefix[i])) return false
  }
  return true
}

// Sessions change in place. Retain only the projection used by the planner,
// never files or responses. A later message outside the prefix is harmless.
function trackHistory(state: State) {
  const observed = new Map<Session, Map<string, ReturnType<typeof readTurnHistory>>>()
  const checks: (() => boolean)[] = []
  const readHistory: typeof readTurnHistory = (session, messageId) => {
    let anchors = observed.get(session)
    if (!anchors) {
      const { agentId, channel } = session
      const direction = session.phone?.direction
      anchors = new Map()
      observed.set(session, anchors)
      checks.push(
        () =>
          session.agentId === agentId &&
          session.channel === channel &&
          session.phone?.direction === direction,
      )
    }
    if (anchors.has(messageId)) return anchors.get(messageId)
    const source = readTurnHistory(session, messageId)
    anchors.set(messageId, source)
    checks.push(() => sameHistory(source, readTurnHistory(session, messageId)))
    return source
  }
  function current() {
    if (!observed.size) return true
    const sessions = new Set(state.sessions)
    for (const session of observed.keys()) if (!sessions.has(session)) return false
    return checks.every((check) => check())
  }
  return { readHistory, current }
}

// Use the caller's authenticated workspace for the entire read. Check the
// login before opening a cursor again: disabling a tenant closes its stores.
export function replayRequests(
  state: State,
  sessionGuard: (req: Request) => () => boolean,
  knowledgeRead: () => KnowledgeRead,
) {
  return async function respond(
    req: Request,
    res: Response,
    work: (
      replay: Replay,
    ) => Promise<
      (EncodedReport & { rehearsalVersion?: string; commit?: () => void; status?: number }) | undefined
    >,
    sourceCurrent?: () => boolean,
  ) {
    const active = sessionGuard(req)
    const controller = new AbortController()
    const cancel = () => controller.abort()
    const { signal } = controller
    const gone = () => signal.aborted || res.destroyed || res.writableEnded
    if (gone()) return
    const known = inputs.map((key) => state[key])
    const history = trackHistory(state)
    const revoked = Symbol()
    const stale = Symbol()
    res.once('close', cancel)
    try {
      const knowledge = knowledgeRead()
      function validate() {
        if (!active()) throw revoked
        if (!knowledge.current() || !inputs.every((key, index) => state[key] === known[index])) throw stale
      }
      const checkpoint = replayCheckpoint(signal, validate)
      const compress =
        req.get('X-ServiceCat-Report-Encoding') === 'gzip' &&
        req.acceptsEncodings('gzip', 'identity') === 'gzip'
      const report = await work({ signal, checkpoint, knowledge, readHistory: history.readHistory, compress })
      if (gone()) return
      if (!report) throw stale
      const { rehearsalVersion } = report
      const { body: payload, decodedBytes } =
        compress &&
        !report.decodedBytes &&
        report.body.length >= 64 * 1024 &&
        (!report.status || report.status < 400)
          ? await encodeCompleteReport(report.body, signal)
          : report
      if (gone()) return
      if (!history.current() || (sourceCurrent && !sourceCurrent())) throw stale
      // Never ask Express to stringify or generate an ETag after validation.
      // A peer can revoke a login or a document while we prepare large JSON.
      validate()
      // A formal write has exactly one synchronous commit point. Nothing
      // may yield between the final checks and the store transaction.
      report.commit?.()
      if (report.status) res.status(report.status)
      res.set('Cache-Control', 'private, no-store')
      res.set('X-ServiceCat-Knowledge', knowledge.version)
      if (rehearsalVersion) res.set('X-ServiceCat-Rehearsal', rehearsalVersion)
      res.set('Content-Type', 'application/json; charset=utf-8')
      res.vary('Accept-Encoding').vary('X-ServiceCat-Report-Encoding')
      res.set('X-ServiceCat-Report-Bytes', String(decodedBytes ?? payload.length))
      if (decodedBytes !== undefined) res.set('Content-Encoding', 'gzip')
      res.set('Content-Length', String(payload.length))
      res.end(payload)
    } catch (error) {
      if (gone()) return
      // A peer may briefly lock a publication journal. No snapshot can
      // be certified then. Keep SQLite details out of the HTTP response.
      if (isSqliteBusy(error)) return res.status(409).json(staleReplay)
      if (error === revoked || !active()) return res.status(403).json({ error: '没有此操作的权限' })
      if (error === stale) return res.status(409).json(staleReplay)
      throw error
    } finally {
      res.off('close', cancel)
    }
  }
}
