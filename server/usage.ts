import type { DatabaseSync } from 'node:sqlite'
import type { EventRecord } from '../shared.ts'
import {
  modelUsage,
  tokenCounts,
  tokenScene,
  type ModelUsage,
  type TokenBucket,
  type TokensReport,
} from '../usage.ts'

const days = 90
const estimateColumns = ['local', 'mixed', 'inputEstimated', 'outputEstimated', 'totalEstimated'] as const
const flags = [
  'reported',
  'partial',
  'missing',
  'inputReported',
  'outputReported',
  'totalReported',
  ...estimateColumns,
] as const
const sums = ['count', 'input', 'output', 'total', ...flags] as const
const estimateColumn = (name: (typeof estimateColumns)[number]) => `${name} INTEGER NOT NULL DEFAULT 0`

function day(date: Date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-')
}

// Calendar boundaries follow the server's local clock, including DST.
function period() {
  const now = new Date()
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1)
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  return { first: day(start), today: day(now), from: start.getTime(), until: end.getTime() }
}
type Period = ReturnType<typeof period>

function retained(db: DatabaseSync, range?: Period) {
  const filter = range ? 'time >= ? AND time < ? AND' : ''
  const events = db.prepare(`SELECT body FROM events WHERE ${filter}
    json_extract(body,'$.type')='model.completed' ORDER BY time,rowid`)
  return events.iterate(...(range ? [range.from, range.until] : []))
}

// An estimate can fill a visible measurement without increasing the
// provider's reporting rate. Keep provenance even when the value is zero.
function contribution(event: EventRecord, { id, model }: ModelUsage) {
  const { input, output, total, estimated = [] } = tokenCounts(event)
  const inputEstimated = input !== null && estimated.includes('input')
  const outputEstimated = output !== null && estimated.includes('output')
  const totalEstimated = total !== null && estimated.includes('total')
  const inputReported = input !== null && !inputEstimated
  const outputReported = output !== null && !outputEstimated
  const totalReported = total !== null && !totalEstimated
  const reported = inputReported && outputReported
  const missing = !inputReported && !outputReported && !totalReported
  const partial = !reported && !missing
  const hasEstimate = inputEstimated || outputEstimated || totalEstimated
  return {
    day: day(new Date(event.time)),
    id,
    model,
    scene: tokenScene(event),
    count: 1,
    input: input ?? 0,
    output: output ?? 0,
    total,
    reported: Number(reported),
    partial: Number(partial),
    missing: Number(missing),
    local: Number(missing && hasEstimate),
    mixed: Number(partial && hasEstimate),
    inputReported: Number(inputReported),
    outputReported: Number(outputReported),
    totalReported: Number(totalReported),
    inputEstimated: Number(inputEstimated),
    outputEstimated: Number(outputEstimated),
    totalEstimated: Number(totalEstimated),
  }
}

function columns(db: DatabaseSync) {
  return new Map(
    db
      .prepare('PRAGMA table_info(token_usage)')
      .all()
      .map((c) => [String(c.name), Number(c.pk)]),
  )
}

function flagColumns(available: Map<string, number>) {
  return flags.map((name) => (available.has(name) ? name : `0 AS ${name}`)).join(',')
}

function eventBucket(event: EventRecord): TokenBucket {
  const item = contribution(event, modelUsage(event))
  return { ...item, total: item.total ?? item.input + item.output }
}

function merge(buckets: Map<string, TokenBucket>, key: string, bucket: TokenBucket) {
  const prior = buckets.get(key)
  if (prior) for (const field of sums) bucket[field] += prior[field]
  buckets.set(key, bucket)
}

// An inactive workspace may never have created the daily table. A platform
// report must not start its runtime, perform a migration or trim its traces.
function fromEvents(db: DatabaseSync, range: Period) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()) return []
  const buckets = new Map<string, TokenBucket>()
  for (const row of retained(db, range)) {
    const event: EventRecord = JSON.parse(String(row.body))
    if (!(event.time >= range.from && event.time < range.until)) continue
    const bucket = eventBucket(event)
    const key = JSON.stringify([bucket.day, bucket.id, bucket.scene, bucket.model])
    merge(buckets, key, bucket)
  }
  return [...buckets.values()].sort(
    (a, b) =>
      b.day.localeCompare(a.day) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : a.scene.localeCompare(b.scene)) ||
      (a.model < b.model ? -1 : a.model > b.model ? 1 : 0),
  )
}

// Older releases combined models that used the same configuration on the
// same day. Split only when the surviving events prove every original
// counter, including the provenance of each measurement. Scan one indexed
// day at a time and retain only its candidate buckets, never the event log.
function splitVerifiedHistory(db: DatabaseSync, write: (bucket: TokenBucket) => void) {
  const { first, today } = period()
  const dates = db.prepare('SELECT DISTINCT day FROM token_usage WHERE day BETWEEN ? AND ? AND count > 1')
  const prior =
    db.prepare(`SELECT id, scene, model, ${sums.map((f) => `CAST(${f} AS REAL) AS ${f}`).join(',')}
    FROM token_usage WHERE day = ? AND count > 1`)
  const rows = db.prepare(
    `SELECT body FROM events WHERE time >= ? AND time < ? AND instr(body, 'model.completed') > 0`,
  )
  const remove = db.prepare('DELETE FROM token_usage WHERE day = ? AND id = ? AND scene = ? AND model = ?')
  const key = (id: string, scene: string) => JSON.stringify([id, scene])
  for (const { day } of dates.all(first, today)) {
    if (typeof day !== 'string') continue
    const start = new Date(day + 'T00:00:00')
    const from = start.getTime()
    const until = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1).getTime()
    if (!Number.isFinite(from)) continue
    const groups = new Map<string, { remaining: TokenBucket; models: Map<string, TokenBucket> }>()
    for (const row of prior.iterate(day)) {
      const remaining = row as TokenBucket
      if (sums.every((f) => Number.isSafeInteger(remaining[f])))
        groups.set(key(remaining.id, remaining.scene), { remaining, models: new Map() })
    }
    if (!groups.size) continue
    for (const row of rows.iterate(from, until)) {
      let event: EventRecord
      try {
        event = JSON.parse(String(row.body))
      } catch {
        continue
      }
      if (
        event?.type !== 'model.completed' ||
        !Number.isSafeInteger(event.time) ||
        event.time < from ||
        event.time >= until ||
        typeof event.data?.modelId !== 'string' ||
        !event.data.modelId ||
        typeof event.data.model !== 'string' ||
        !event.data.model
      )
        continue
      const id = key(event.data.modelId, tokenScene(event))
      const group = groups.get(id)
      if (!group) continue
      const bucket = eventBucket(event)
      for (const field of sums) group.remaining[field] -= bucket[field]
      if (sums.some((f) => group.remaining[f] < 0)) groups.delete(id)
      else merge(group.models, bucket.model, bucket)
    }
    for (const { remaining, models } of groups.values()) {
      if (models.size < 2 || !models.has(remaining.model) || !sums.every((f) => remaining[f] === 0)) continue
      remove.run(day, remaining.id, remaining.scene, remaining.model)
      for (const bucket of models.values()) write(bucket)
    }
  }
}

// Keep integer counters in SQLite. Only convert for the JS report, so
// even a sum beyond Number.MAX_SAFE_INTEGER can be read (approximately).
const counters = 'id,model,count,CAST(input AS REAL) AS input,CAST(output AS REAL) AS output'

function prepareReport(db: DatabaseSync, projection: string | undefined) {
  const daily =
    projection &&
    db.prepare(
      `SELECT day,scene,${counters},CAST(total AS REAL) AS total,
    ${projection} FROM token_usage WHERE day BETWEEN ? AND ? ORDER BY day DESC,id,scene,model`,
    )
  return (): TokensReport => {
    const range = period()
    const rows = daily ? (daily.all(range.first, range.today) as TokenBucket[]) : fromEvents(db, range)
    return { today: range.today, days, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, rows }
  }
}

export function readTokenReport(db: DatabaseSync): TokensReport {
  const available = columns(db)
  return prepareReport(db, available.size ? flagColumns(available) : undefined)()
}

// Both counters live in the tenant's existing database. An upgrade can have
// lifetime counters for calls whose traces have already expired. Migrate
// the missing counter only, atomically with its table creation.
export function openUsage(db: DatabaseSync) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    const bootstrapTotals = !exists.get('model_usage')
    const available = columns(db)
    const bootstrapDays = !available.size
    // The configured connection ID survives changing the upstream model.
    // Old buckets may already aggregate expired events. Transfer stored
    // counters verbatim before trying to recover individual models.
    const byConnection = !bootstrapDays && !available.get('model')
    if (byConnection) db.exec('ALTER TABLE token_usage RENAME TO token_usage_by_connection')
    db.exec(`CREATE TABLE IF NOT EXISTS model_usage(
        id TEXT PRIMARY KEY, model TEXT NOT NULL, count INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS token_usage(
        day TEXT NOT NULL, id TEXT NOT NULL, scene TEXT NOT NULL, model TEXT NOT NULL,
        count INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, total INTEGER NOT NULL,
        reported INTEGER NOT NULL, partial INTEGER NOT NULL, missing INTEGER NOT NULL,
        inputReported INTEGER NOT NULL, outputReported INTEGER NOT NULL, totalReported INTEGER NOT NULL,
        ${estimateColumns.map(estimateColumn).join(',')},
        PRIMARY KEY(day,id,scene,model), CHECK(count = reported + partial + missing)
      ) WITHOUT ROWID, STRICT`)
    if (byConnection) {
      db.exec(`INSERT INTO token_usage(day,id,scene,model,${sums.join(',')})
        SELECT day,id,scene,model,count,input,output,total,${flagColumns(available)} FROM token_usage_by_connection;
        DROP TABLE token_usage_by_connection`)
    } else if (!bootstrapDays)
      for (const name of estimateColumns)
        if (!available.has(name)) db.exec(`ALTER TABLE token_usage ADD COLUMN ${estimateColumn(name)}`)

    const addTotal = db.prepare(`INSERT INTO model_usage VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET model=excluded.model, count=count+1, input=input+excluded.input, output=output+excluded.output`)
    const addDay = db.prepare(`INSERT INTO token_usage(day,id,scene,model,${sums.join(',')})
      VALUES(:day,:id,:scene,:model,:count,:input,:output,
        coalesce(:total, CAST(:input AS INTEGER) + CAST(:output AS INTEGER)),${flags.map((name) => ':' + name).join(',')})
      ON CONFLICT(day,id,scene,model) DO UPDATE SET
        ${sums.map((name) => `${name}=${name}+excluded.${name}`).join(',')}`)

    if (byConnection && exists.get('events')) splitVerifiedHistory(db, (bucket) => addDay.run(bucket))

    function accumulate(event: EventRecord, lifetime: boolean, daily: boolean, range: Period) {
      const row = modelUsage(event)
      if (lifetime && event.data.personalPlan !== true)
        addTotal.run(row.id, row.model, 1, row.input, row.output)
      if (daily && event.time >= range.from && event.time < range.until) addDay.run(contribution(event, row))
    }
    if (bootstrapTotals || bootstrapDays) {
      const range = period()
      for (const row of retained(db, bootstrapTotals ? undefined : range))
        accumulate(JSON.parse(String(row.body)), bootstrapTotals, bootstrapDays, range)
    }

    const totals = db.prepare(`SELECT ${counters} FROM model_usage ORDER BY count DESC,id`)
    const expire = db.prepare('DELETE FROM token_usage WHERE day < ? OR day > ?')
    const tokens = prepareReport(db, flags.join(','))
    db.exec('COMMIT')
    return {
      record: (event: EventRecord) => accumulate(event, true, true, period()),
      read: () => totals.all() as ModelUsage[],
      tokens,
      trim() {
        const { first, today } = period()
        expire.run(first, today)
      },
    }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
