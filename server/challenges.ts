import { createHash, randomUUID } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Router, type ErrorRequestHandler } from 'express'
import { z } from 'zod'
import {
  dispatchLimit,
  issueOptions,
  type Dispatch,
  type Issue,
  type Judgment,
  type Mission,
  type MissionSummary,
  type Round,
  type Vote,
} from '../challenges.ts'
import { buildTurns } from '../turns.ts'
import type { Message } from '../shared.ts'
import { projectSession } from './access.ts'
import type { User } from './auth.ts'
import type { openStore } from './store.ts'
import { reviewReports } from './reviewReports.ts'
import { challengeLimits } from './challengeLimits.ts'
import { missionDelivery, type DeliveryVault } from './missionDelivery.ts'

type Store = ReturnType<typeof openStore>
const ref = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w.:-]+$/)
const dispatch = z
  .object({
    requestId: z.uuid(),
    deliveryIds: z.array(z.uuid()).max(8).optional(),
    deliveryVersion: z.int().nonnegative().optional(),
    title: z.string().trim().min(1).max(80),
    copies: z.union([z.literal(1), z.literal(2)]),
    assignees: z
      .array(z.uuid())
      .min(1)
      .max(dispatchLimit * 2),
    turns: z
      .array(z.object({ sessionId: ref, messageId: ref }).strict())
      .min(1)
      .max(dispatchLimit),
  })
  .strict()
const ballot = z
  .object({
    itemId: z.uuid(),
    verdict: z.enum(['pass', 'fail', 'unsure']),
    issue: z.enum(Object.keys(issueOptions) as Issue[]).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict()
const resolution = ballot.extend({ verdict: z.enum(['pass', 'fail']) })
const timedBallot = ballot.extend({ activeMs: z.int().min(1).max(3600000).optional() })
const filters = z
  .object({
    days: z.enum(['0', '1', '7', '30', '90']).default('0'),
    missionId: z.uuid().optional(),
    reviewerId: z.uuid().optional(),
  })
  .strict()
const transfer = z.object({ from: z.uuid(), to: z.uuid() }).strict()

class ChallengeError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
function conflict(message: string): never {
  throw new ChallengeError(409, message)
}
function judge(input: unknown, resolve: boolean) {
  const parsed = (resolve ? resolution : timedBallot).parse(input)
  const { itemId, verdict, issue, note } = parsed
  if (verdict === 'fail' && !issue) throw new Error('请为不通过的结论选择问题类型')
  const judgment: Judgment = {
    verdict,
    issue: verdict === 'fail' ? issue : undefined,
    note: note || undefined,
  }
  return {
    itemId,
    judgment,
    activeMs: 'activeMs' in parsed && typeof parsed.activeMs === 'number' ? parsed.activeMs : undefined,
  }
}

function snapshots(store: Store, root: string, { turns }: Dispatch) {
  const ids = new Set(turns.map((t) => t.sessionId))
  const sessions = [...ids].map(
    (id) => store.getSession(id) ?? conflict('所选轮次不存在或尚未完成，请重新选择'),
  )
  const selected = buildTurns({ sessions, tasks: [], events: [] })
  const byId = new Map(selected.map((turn) => [turn.session.id + '/' + turn.input.id, turn]))
  let bytes = 0
  return turns.map(({ sessionId, messageId }) => {
    const t = byId.get(sessionId + '/' + messageId)
    if (
      !t ||
      (!t.input.text.trim() && !t.input.attachments?.length) ||
      t.session.pendingReply?.turnId === messageId ||
      t.responses.some((m) => m.streaming)
    )
      conflict('所选轮次不存在或尚未完成，请重新选择')
    // Use the desk projection even for a manager. No model names, prompts,
    // traces, existing reviews or original attachment bytes enter the snapshot.
    const visible = projectSession(
      { role: 'agent', id: '', name: '' },
      { ...t.session, messages: [t.input, ...t.responses] },
    )
    const [input, ...responses] = visible.messages.map((m): Message => ({
      id: m.id,
      role: m.role,
      createdAt: m.createdAt,
      text: m.text,
      source: m.source,
      card: m.card,
      attachments: m.attachments?.map(({ name, mime }, index) => ({
        name,
        mime,
        url:
          root +
          '/sessions/' +
          encodeURIComponent(sessionId) +
          '/messages/' +
          encodeURIComponent(m.id) +
          '/attachments/' +
          index,
      })),
    }))
    const snapshot: Round = {
      id: randomUUID(),
      sessionId,
      messageId,
      ordinal: t.ordinal,
      input,
      responses,
      intents: t.intents.map((i) => i.type),
    }
    const body = JSON.stringify(snapshot)
    bytes += Buffer.byteLength(body)
    if (bytes > 4 * 1024 * 1024) throw new Error('所选轮次内容过长，请减少分发数量')
    return { id: snapshot.id, body }
  })
}

type SummaryRow = Omit<MissionSummary, 'closed'> & { closed: number }
type ItemRow = { id: string; body: string; result: string | null; disputed: number; earned: number | null }
type Seat = { itemId: string; owner: string; vote: string | null }
const manager = (user: User) => user.role === 'admin' || user.role === 'operator'
const decode = (text: string) => JSON.parse(text) as Vote
const sameDecision = (a: Judgment, b: Judgment) => a.verdict === b.verdict && a.issue === b.issue
const sameVote = (saved: Vote, next: Judgment, user: User) =>
  saved.by === user.id && sameDecision(saved, next) && saved.note === next.note

// New decisions include the issue, but old verdict-only scores are immutable.
const points = `CASE WHEN json_extract(a.vote,'$.verdict')=json_extract(q.result,'$.verdict')
  AND (json_extract(q.result,'$.origin') IS NOT 'manual'
       OR json_extract(a.vote,'$.issue') IS json_extract(q.result,'$.issue'))
  THEN 10 ELSE 0 END`

export function createChallenges(
  dataDir: string,
  tenantId: string,
  store: Store,
  staff: () => User[],
  vault?: DeliveryVault,
  transport?: typeof fetch,
) {
  const root = (tenantId === 'default' ? '' : '/t/' + tenantId) + '/api'
  const file = join(dataDir, 'challenges.sqlite')
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  // Keep ballots entirely outside the workspace document, SSE and session
  // audit streams. One immutable question, one row per reviewer, no score ledger.
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS missions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, creator TEXT NOT NULL,
      requestId TEXT NOT NULL, digest TEXT NOT NULL, copies INTEGER NOT NULL CHECK(copies IN (1,2)),
      createdAt INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0, UNIQUE(creator,requestId)
    );
    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY, missionId TEXT NOT NULL REFERENCES missions(id),
      position INTEGER NOT NULL, body TEXT NOT NULL, result TEXT, disputed INTEGER NOT NULL DEFAULT 0,
      UNIQUE(missionId,position)
    );
    CREATE TABLE IF NOT EXISTS assignments (
      itemId TEXT NOT NULL REFERENCES questions(id), owner TEXT NOT NULL, slot INTEGER NOT NULL,
      vote TEXT, PRIMARY KEY(itemId,owner), UNIQUE(itemId,slot)
    );
    CREATE INDEX IF NOT EXISTS assigned_staff ON assignments(owner,itemId)`)
  const limits = challengeLimits(db)
  const request = db.prepare('SELECT id,digest FROM missions WHERE creator=? AND requestId=?')
  const add = db.prepare(
    'INSERT INTO missions(id,title,creator,requestId,digest,copies,createdAt) VALUES(?,?,?,?,?,?,?)',
  )
  const question = db.prepare('INSERT INTO questions(id,missionId,position,body) VALUES(?,?,?,?)')
  const seat = db.prepare('INSERT INTO assignments(itemId,owner,slot) VALUES(?,?,?)')
  const assigned = db.prepare(`SELECT a.itemId,a.owner,a.vote FROM questions q
    JOIN assignments a ON a.itemId=q.id WHERE q.missionId=? ORDER BY q.position,a.slot`)
  const questions = db.prepare(`SELECT q.id,q.body,q.result,q.disputed,
    CASE WHEN a.owner IS NOT NULL THEN ${points} END AS earned
    FROM questions q LEFT JOIN assignments a ON a.itemId=q.id AND a.owner=?
    WHERE q.missionId=? AND (? OR a.owner IS NOT NULL) ORDER BY q.position`)
  const current = db.prepare('SELECT closed FROM missions WHERE id=?')
  const status = db.prepare('SELECT disputed,result FROM questions WHERE id=? AND missionId=?')
  const record = db.prepare('UPDATE assignments SET vote=? WHERE itemId=? AND owner=? AND vote IS NULL')
  const finish = db.prepare('UPDATE questions SET result=?,disputed=? WHERE id=?')
  const replace = db.prepare('UPDATE assignments SET owner=? WHERE itemId=? AND owner=? AND vote IS NULL')
  const end = db.prepare('UPDATE missions SET closed=1 WHERE id=? AND closed=0')
  // A pending reviewer cannot learn a peer's judgment via aggregate counts:
  // only fully submitted questions have a dispute or a final verdict.
  function summaryQuery(single: boolean) {
    return db.prepare(`SELECT m.id,m.title,m.createdAt,m.copies,m.closed,
      count(*) AS total, count(q.result) AS decided, sum(q.disputed) AS disputed,
      sum(CASE WHEN json_extract(q.result,'$.verdict')='fail' THEN 1 ELSE 0 END) AS failed,
      count(a.owner) AS mine, count(a.vote) AS done,
      sum(${points}) AS points
      FROM missions m JOIN questions q ON q.missionId=m.id
      LEFT JOIN assignments a ON a.itemId=q.id AND a.owner=?
      WHERE (? OR a.owner IS NOT NULL) ${single ? 'AND m.id=?' : ''}
      GROUP BY m.id ORDER BY m.createdAt DESC,m.rowid DESC`)
  }
  const summaries = summaryQuery(false),
    summary = summaryQuery(true)
  const reports = reviewReports(db)
  function project(row: SummaryRow): MissionSummary {
    return { ...row, closed: Boolean(row.closed) }
  }
  function seats(id: string) {
    const groups = new Map<string, Seat[]>()
    for (const row of assigned.all(id) as Seat[]) {
      const members = groups.get(row.itemId) ?? []
      members.push(row)
      groups.set(row.itemId, members)
    }
    return groups
  }
  function mission(id: string, user: User): Mission {
    const full = manager(user)
    const row = summary.get(user.id, Number(full), id) as SummaryRow | undefined
    if (!row) throw new ChallengeError(404, '挑战不存在或无权查看')
    const members = seats(id)
    const items = (questions.all(user.id, id, Number(full)) as ItemRow[]).map((q) => {
      const raw = JSON.parse(q.body) as Round
      const group = members.get(q.id)!
      const visible = full ? group : group.filter((s) => s.owner === user.id)
      const complete = group.every((s) => s.vote)
      const votes = visible.flatMap((s) =>
        s.vote && (complete || s.owner === user.id) ? [decode(s.vote)] : [],
      )
      const result = q.result ? decode(q.result) : undefined
      return {
        ...raw,
        earned: q.earned ?? undefined,
        assigned: visible.map((s) => s.owner),
        submitted: visible.filter((s) => s.vote).map((s) => s.owner),
        votes,
        disputed: Boolean(q.disputed),
        result: full || !result ? result : { verdict: result.verdict, by: '', at: result.at },
      }
    })
    return { ...project(row), items }
  }
  const listeners = new Set<(involved: Set<string>) => void>()
  const delivery =
    vault &&
    missionDelivery(
      db,
      tenantId,
      vault,
      staff,
      () => {
        for (const notify of listeners) notify(new Set())
      },
      transport,
    )
  function write(fn: (involved: Set<string>) => string, user: User) {
    const involved = new Set<string>()
    let result: Mission
    db.exec('BEGIN IMMEDIATE')
    try {
      const id = fn(involved)
      result = mission(id, user)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    if (involved.size) {
      delivery?.wake()
      reports.invalidate(result.id)
      for (const notify of listeners) notify(involved)
    }
    return result
  }
  function ensureOpen(id: string) {
    const row = current.get(id)
    if (!row) throw new ChallengeError(404, '挑战不存在或无权查看')
    if (row.closed) conflict('挑战已终止，无法继续操作')
  }
  function create(input: Dispatch, user: User, involved: Set<string>) {
    const { requestId, title, copies, turns, assignees } = input
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const previous = request.get(user.id, requestId)
    if (previous) {
      if (previous.digest !== digest) conflict('本次分发编号已使用，请勿更改内容后重试')
      return String(previous.id)
    }
    if (new Set(turns.map((t) => t.sessionId + '/' + t.messageId)).size !== turns.length)
      throw new Error('同一轮次不能重复分发')
    if (assignees.length < copies || new Set(assignees).size !== assignees.length)
      throw new Error('请选择不同的在职评审，人数不能少于每题份数')
    const available = new Set(staff().map((s) => s.id))
    if (!assignees.every((id) => available.has(id))) conflict('评审人员不存在或已停用，请重新选择')
    const rounds = snapshots(store, root, input)
    limits.check(rounds, input)
    const id = randomUUID()
    add.run(id, title, user.id, requestId, digest, copies, Date.now())
    rounds.forEach((round, index) => {
      question.run(round.id, id, index, round.body)
      for (let slot = 0; slot < copies; slot++) {
        const owner = assignees[(index * copies + slot) % assignees.length]
        seat.run(round.id, owner, slot)
        involved.add(owner)
      }
    })
    delivery?.assigned(id, input.deliveryIds, input.deliveryVersion)
    return id
  }
  function submit(id: string, user: User, input: unknown, resolve: boolean, involved: Set<string>) {
    const { itemId, judgment, activeMs } = judge(input, resolve)
    const state = status.get(itemId, id)
    const group = seats(id).get(itemId)
    if (!state || !group) throw new ChallengeError(404, '题目不存在')
    const vote: Vote = { ...judgment, by: user.id, at: Date.now(), activeMs }
    if (resolve) {
      const previous = state.result && decode(String(state.result))
      if (
        previous &&
        sameVote(previous, judgment, user) &&
        (previous.origin === 'manual' ||
          group.some((s) => s.vote && decode(s.vote).verdict !== judgment.verdict))
      )
        return id
      ensureOpen(id)
      if (!state.disputed) conflict('仅可裁决待处理的分歧')
      finish.run(JSON.stringify({ ...vote, origin: 'manual' }), 0, itemId)
      delivery?.reviewed(id)
      for (const member of group) involved.add(member.owner)
      return id
    }
    const mine = group.find((s) => s.owner === user.id)
    if (!mine) throw new ChallengeError(403, '无权评审此题')
    if (mine.vote) {
      if (sameVote(decode(mine.vote), judgment, user)) return id
      conflict('已提交评审，不能修改')
    }
    ensureOpen(id)
    mine.vote = JSON.stringify(vote)
    record.run(mine.vote, itemId, user.id)
    for (const member of group) involved.add(member.owner)
    if (group.every((s) => s.vote)) {
      const votes = group.map((s) => decode(s.vote!))
      const first = votes[0]
      const agreed = first.verdict !== 'unsure' && votes.every((v) => sameDecision(v, first))
      finish.run(agreed ? JSON.stringify(first) : null, Number(!agreed), itemId)
      delivery?.reviewed(id, agreed ? undefined : group.map((s) => s.owner))
    }
    return id
  }
  function reassign(id: string, body: unknown, involved: Set<string>) {
    const { from, to } = transfer.parse(body)
    ensureOpen(id)
    if (!staff().some((s) => s.id === to)) conflict('评审人员不存在或已停用，请重新选择')
    let count = 0
    for (const [itemId, group] of seats(id)) {
      if (!group.some((s) => s.owner === from && !s.vote)) continue
      if (group.some((s) => s.owner === to)) conflict('转派后同一题会有重复评审')
      replace.run(to, itemId, from)
      count++
    }
    if (!count) conflict('原评审已无待提交的题目')
    involved.add(from).add(to)
    delivery?.reassigned(id, to, count)
    return id
  }
  const router = Router()
  if (delivery) router.use('/delivery', delivery.router)
  router.get('/', (_req, res) => {
    const user: User = res.locals.user
    const full = manager(user)
    res.json({
      staff: full ? staff() : [],
      missions:
        reports.summaries(user.id, full) ??
        (summaries.all(user.id, Number(full)) as SummaryRow[]).map(project),
    })
  })
  router.get('/stats', async (req, res) => {
    const { days, missionId, reviewerId } = filters.parse(req.query)
    const user: User = res.locals.user
    const full = manager(user)
    if (!full && reviewerId && reviewerId !== user.id) throw new ChallengeError(403, '没有此操作的权限')
    const since = days === '0' ? 0 : Date.now() - Number(days) * 86400000
    const stats = await reports.stats(since, missionId, full ? reviewerId : user.id, () => res.destroyed)
    if (!stats || !db.isOpen) {
      if (!res.destroyed) res.status(503).json({ error: '服务暂不可用' })
      return
    }
    res.json({ ...stats, capacity: full ? limits.capacity() : undefined })
  })
  router.get('/:id', (req, res) => res.json(mission(req.params.id, res.locals.user)))
  router.post('/:id/vote', (req, res) => {
    const user: User = res.locals.user
    res.json(write((involved) => submit(req.params.id, user, req.body, false, involved), user))
  })
  router.use((_req, res, next) => {
    if (manager(res.locals.user)) next()
    else res.status(403).json({ error: '没有此操作的权限' })
  })
  router.post('/', (req, res) => {
    const user: User = res.locals.user
    const input = dispatch.parse(req.body)
    res.json(write((involved) => create(input, user, involved), user))
  })
  router.post('/:id/resolve', (req, res) => {
    const user: User = res.locals.user
    res.json(write((involved) => submit(req.params.id, user, req.body, true, involved), user))
  })
  router.post('/:id/reassign', (req, res) =>
    res.json(write((involved) => reassign(req.params.id, req.body, involved), res.locals.user)),
  )
  router.post('/:id/close', (req, res) => {
    z.object({}).strict().parse(req.body)
    res.json(
      write((involved) => {
        if (end.run(req.params.id).changes) {
          delivery?.terminated(req.params.id)
          for (const group of seats(req.params.id).values())
            for (const member of group) involved.add(member.owner)
        }
        return req.params.id
      }, res.locals.user),
    )
  })
  const errors: ErrorRequestHandler = (error, _req, res, next) => {
    if (error instanceof ChallengeError) res.status(error.status).json({ error: error.message })
    else if (error instanceof Error && 'status' in error && (error.status === 409 || error.status === 403))
      res.status(error.status).json({ error: error.message })
    else next(error)
  }
  router.use(errors)
  return {
    router,
    listeners,
    close: () => {
      delivery?.close()
      reports.close()
      db.close()
    },
  }
}
