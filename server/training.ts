import { createHash, randomUUID } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { Router, type ErrorRequestHandler } from 'express'
import { z } from 'zod'
import {
  normalizeAnswer,
  listeningCondition,
  trainingExport,
  trainingFormats,
  trainingInputSchema,
  trainingRows,
  trainingSteps,
  type TrainingBoard,
  type TrainingInput,
  type TrainingMeta,
  type TrainingRecord,
  type TrainingScope,
} from '../training.ts'
import type { User } from './auth.ts'
import type { openStore } from './store.ts'
import { buildTurns, type Turn } from '../turns.ts'
import { taskEvidence } from '../trainingTask.ts'

const limit = 2000
const maxBytes = 64 * 1024
const maxExportBytes = 16 * 1024 * 1024
const ref = z.strictObject({ id: z.uuid(), revision: z.int().positive() })
const save = z.strictObject({ input: trainingInputSchema, previous: ref.nullable() })
const selection = z.strictObject({
  format: z.enum(trainingFormats),
  records: z
    .array(ref)
    .min(1)
    .max(100)
    .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length),
})

type Store = ReturnType<typeof openStore>
type Row = Omit<TrainingMeta, 'source'> & { sessionId: string | null; messageId: string | null }
class TrainingError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
function conflict(message: string): never {
  throw new TrainingError(409, message)
}

// Limit indexing to selected sessions, once per request even on bulk export.
// No tool arguments, results, event payloads or receipts enter the label.
function sourceEvidence(store: Store, inputs: TrainingInput[]) {
  const ids = new Set(inputs.flatMap((input) => (input.task && input.source ? [input.source.sessionId] : [])))
  const sessions = new Map<string, Turn[]>()
  if (ids.size) {
    const turns = buildTurns({
      sessions: store.state.sessions.filter((s) => ids.has(s.id)),
      tasks: store.state.tasks,
      events: store.state.events,
      badCases: [],
    })
    for (const turn of turns) {
      const id = turn.session.id
      if (!sessions.has(id)) sessions.set(id, [])
      sessions.get(id)!.push(turn)
    }
  }
  return (input: TrainingInput) => {
    if (!input.task || !input.source) return undefined
    const evidence = taskEvidence(input, sessions.get(input.source.sessionId) ?? [])
    if (!evidence) conflict('任务来源已变化，请重新选择原始轮次')
    return evidence
  }
}

function scopeOf(store: Store, { source, prompt, label }: TrainingInput): TrainingScope {
  if (!source) return 'manual'
  const session = store.getSession(source.sessionId)
  const input = session?.messages.find((m) => m.id === source.messageId)
  if (!session || input?.role !== 'user' || input.inherited || input.text.trim() !== prompt)
    conflict('原始轮次不存在或原话已变化，请重新选择')
  // Match buildTurns for historical replies without turnId. A late stream
  // carrying its own turnId must not invalidate an unrelated single turn.
  let latest: string | undefined
  for (const message of session.messages) {
    if (message.role === 'user') latest = message.id
    if (message.streaming && (message.turnId ?? latest) === input.id) conflict('本轮尚未完成，请稍后重试')
  }
  if (session.pendingReply?.turnId === input.id) conflict('本轮尚未完成，请稍后重试')
  if (label.kind === 'trajectory') {
    const pending = session.pendingReply?.turnId
    if (pending) {
      const index = session.messages.findIndex((m) => m.id === pending)
      const end = label.endMessageId
        ? session.messages.findIndex((m) => m.id === label.endMessageId)
        : session.messages.length
      if (index >= session.messages.indexOf(input) && index <= end) conflict('对话轨迹尚未完成，请稍后重试')
    }
    if (!isDeepStrictEqual(trainingSteps(session, input.id, label.endMessageId), label.steps))
      conflict('对话轨迹已变化，请重新载入原始轮次')
  }
  if (session.sandbox || session.simulation) return 'sandbox'
  return session.demo ? 'demo' : 'live'
}

// The key contains no reviewer-supplied row ID. One vote per reviewer and
// source, except separately identified policy rollouts for the same prompt.
function identity({ source, prompt, label, tts }: TrainingInput) {
  const unit = source ? [source.sessionId, source.messageId] : [prompt.normalize('NFKC')]
  // Imported evaluations can share a prompt. A different candidate or set
  // is a different sample. Reversing the vote or ranking is a revision.
  if (!source) {
    if (label.kind === 'pointwise' || label.kind === 'dimensions') unit.push(normalizeAnswer(label.response))
    if (label.kind === 'pairwise' || label.kind === 'listwise') {
      const candidates = label.kind === 'pairwise' ? [label.a, label.b] : label.responses
      unit.push(...candidates.map(normalizeAnswer).sort())
    }
  }
  // A dry take and the same clip under different listening conditions
  // are independent observations. Preserve the legacy identity for all
  // historical labels with no listening dimensions.
  if (tts) unit.push(...listeningCondition(tts))
  const rollout = label.kind === 'ppo' || label.kind === 'grpo' ? label.rolloutId : null
  return createHash('sha256')
    .update(JSON.stringify([unit, label.kind, rollout]))
    .digest('hex')
}
function meta({ sessionId, messageId, ...rest }: Row): TrainingMeta {
  return sessionId && messageId ? { ...rest, source: { sessionId, messageId } } : rest
}

export function createTraining(dataDir: string, store: Store) {
  // Each workspace owns this database. Labels, comments and generated text
  // never enter the shared workspace snapshot, event stream or config backups.
  const file = join(dataDir, 'training.sqlite')
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS labels (
      id TEXT PRIMARY KEY NOT NULL,
      reviewer TEXT NOT NULL, author TEXT NOT NULL, identity TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0), updatedAt INTEGER NOT NULL,
      scope TEXT NOT NULL CHECK(scope IN ('manual','demo','live','sandbox')),
      kind TEXT GENERATED ALWAYS AS (json_extract(body,'$.label.kind')) STORED NOT NULL,
      preview TEXT GENERATED ALWAYS AS (substr(json_extract(body,'$.prompt'),1,90)) STORED NOT NULL,
      sessionId TEXT GENERATED ALWAYS AS (json_extract(body,'$.source.sessionId')) STORED,
      messageId TEXT GENERATED ALWAYS AS (json_extract(body,'$.source.messageId')) STORED,
      body TEXT NOT NULL CHECK(json_valid(body) AND octet_length(body)<=${maxBytes}),
      CHECK((sessionId IS NULL)=(messageId IS NULL) AND (scope='manual')=(sessionId IS NULL)),
      UNIQUE(reviewer,identity)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS labels_limit BEFORE INSERT ON labels
    WHEN (SELECT COUNT(*) FROM labels)>=${limit} BEGIN SELECT RAISE(ABORT,'training_full'); END;`)
  const columns = 'id,reviewer,author,revision,updatedAt,scope,kind,preview,sessionId,messageId'
  const list = db.prepare('SELECT ' + columns + ' FROM labels ORDER BY updatedAt DESC,rowid DESC')
  const byId = db.prepare('SELECT ' + columns + ',body FROM labels WHERE id=?')
  const byKey = db.prepare('SELECT id FROM labels WHERE reviewer=? AND identity=?')
  const add = db.prepare(
    'INSERT INTO labels (id,reviewer,author,identity,revision,updatedAt,scope,body) VALUES (?,?,?,?,1,?,?,?)',
  )
  const edit = db.prepare(
    'UPDATE labels SET identity=?,revision=revision+1,updatedAt=?,author=?,body=? WHERE id=? AND revision=? AND reviewer=?',
  )
  const remove = db.prepare('DELETE FROM labels WHERE id=? AND revision=?')

  function get(id: string): TrainingRecord {
    const row = byId.get(id) as (Row & { body: string }) | undefined
    if (!row) throw new TrainingError(404, '标注不存在或已删除')
    const { body, ...summary } = row
    return { ...JSON.parse(body), ...meta(summary) }
  }
  function transaction<T>(run: () => T, write = true) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const result = run()
      db.exec('COMMIT')
      return result
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }

  const router = Router()
  router.get('/', (_req, res) => {
    res.json({ rows: (list.all() as Row[]).map(meta), limit } satisfies TrainingBoard)
  })
  router.get('/:id', (req, res) => {
    res.json(get(z.uuid().parse(req.params.id)))
  })
  router.post('/', (req, res) => {
    const user: User = res.locals.user
    const { input, previous } = save.parse(req.body)
    const scope = scopeOf(store, input)
    const evidence = input.task ? sourceEvidence(store, [input])(input) : undefined
    const body = JSON.stringify(evidence ? { ...input, taskEvidence: evidence } : input)
    if (Buffer.byteLength(body) > maxBytes) throw new TrainingError(413, '单条训练标注不能超过 64 KiB')
    const key = identity(input)
    const result = transaction(() => {
      const found = byKey.get(user.id, key)
      if (!previous && !found) {
        const id = randomUUID()
        add.run(id, user.id, user.name, key, Date.now(), scope, body)
        return get(id)
      }
      const current = get(previous?.id ?? String(found!.id))
      if (current.reviewer !== user.id) throw new TrainingError(403, '只能修订本人提交的标注')
      if (
        current.kind !== input.label.kind ||
        current.scope !== scope ||
        !isDeepStrictEqual(current.source, input.source)
      )
        conflict('不能更改标注来源或类型')
      if (previous && !isDeepStrictEqual(listeningCondition(current.tts), listeningCondition(input.tts)))
        conflict('听评条件已更改，请另存为新标注')
      if (found && found.id !== current.id) conflict('这个样本已有同类标注，请打开原记录修订')
      // A retry after a lost response is a no-op, including after an edit.
      if (
        (!previous || previous.revision === current.revision || previous.revision + 1 === current.revision) &&
        current.prompt === input.prompt &&
        current.note === input.note &&
        isDeepStrictEqual(current.tts, input.tts) &&
        isDeepStrictEqual(current.task, input.task) &&
        isDeepStrictEqual(current.taskEvidence, evidence) &&
        isDeepStrictEqual(current.label, input.label)
      )
        return current
      if (!previous) conflict('这个样本已有同类标注，请打开原记录修订')
      if (current.revision !== previous.revision) conflict('标注已更新，请刷新后再修订')
      if (!edit.run(key, Date.now(), user.name, body, current.id, current.revision, user.id).changes)
        conflict('标注已更新，请刷新后再修订')
      return get(current.id)
    })
    res.json(result)
  })
  router.post('/remove', (req, res) => {
    const user: User = res.locals.user
    const { id, revision } = ref.parse(req.body)
    transaction(() => {
      const current = get(id)
      if (current.reviewer !== user.id && user.role !== 'admin')
        throw new TrainingError(403, '只能删除本人提交的标注')
      if (!remove.run(id, revision).changes) conflict('标注已更新，请刷新后再删除')
    })
    res.json({ ok: true })
  })
  router.post('/export', (req, res) => {
    if (res.locals.user.role !== 'admin') throw new TrainingError(403, '仅管理员可导出训练数据')
    const { records, format } = selection.parse(req.body)
    const rows = transaction(
      () =>
        records.map(({ id, revision }) => {
          const record = get(id)
          if (record.revision !== revision || scopeOf(store, record) !== record.scope)
            conflict('标注或来源已变化，请刷新后重新选择')
          return record
        }),
      false,
    )
    if (rows.some((r) => r.scope !== rows[0].scope)) conflict('不同来源的数据请分开导出')
    if ((format === 'task' || format === 'raw') && rows.some((r) => r.task)) {
      const evidence = sourceEvidence(store, rows)
      if (rows.some((r) => !isDeepStrictEqual(r.taskEvidence, evidence(r))))
        conflict('任务证据已变化，请重新复核原始轮次')
    }
    // Only preference exports can expand the 100 × 64 KiB input bound.
    // Check one line at a time before materializing up to 28 pairs per ranking.
    if ((format === 'rm' || format === 'dpo') && rows.some((r) => r.kind === 'listwise')) {
      let bytes = 0
      for (const record of rows) {
        for (const line of trainingRows(record, format)) {
          bytes += Buffer.byteLength(JSON.stringify(line)) + 1
          if (bytes > maxExportBytes) throw new TrainingError(413, '偏好数据展开后超过 16 MiB，请分批导出')
        }
      }
    }
    res.json(trainingExport(rows, format))
  })
  const errors: ErrorRequestHandler = (err, _req, res, next) => {
    if (err instanceof z.ZodError) return next(err)
    if (err instanceof TrainingError) return res.status(err.status).json({ error: err.message })
    if (err instanceof Error && err.message === 'training_full')
      return res.status(409).json({ error: '标注条数已达上限，请先导出并清理旧记录' })
    res.status(500).json({ error: '训练标注处理失败，请重试' })
  }
  router.use(errors)
  return { router, close: () => db.close() }
}
