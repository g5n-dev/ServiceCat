import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RaceReport } from './race.ts'

// Durable audit projection for sealed race reports. The large report body lives
// in its own SQLite file (race.sqlite) under the dataDir, never inside the
// workspace configuration snapshot that the studio store commits on every
// config write.
//
// Version contract: every persisted row carries an explicit schemaVersion.
// A row written by a newer/unsupported build must be rejected on read instead
// of being silently reinterpreted as a current report. The body hash is a
// sha256 over the canonical serialized envelope; a tampered or truncated body
// fails integrity and is reported as corrupt rather than returned as a
// misleading result.

export const RACE_SCHEMA_VERSION = 1

export type RaceRerunRef = { reportId: string; outcomeId: string }

export type RaceEnvelope = {
  schemaVersion: number
  reportId: string
  createdAt: number
  replayOf: string | null
  rerunOf: RaceRerunRef | null
  report: RaceReport
}

export type RaceRegression = {
  badcaseId: string
  originReportId: string
  originOutcomeId: string
  originModelId: string
  evaluationId: string | null
  rerunReportId: string
  passed: boolean
  createdAt: number
}

export type RaceGetOutcome =
  | { kind: 'ok'; envelope: RaceEnvelope }
  | { kind: 'missing' }
  | { kind: 'corrupt'; reportId: string; reason: string }

type EnvelopeMeta = Pick<RaceEnvelope, 'schemaVersion' | 'reportId' | 'createdAt' | 'replayOf' | 'rerunOf'>

function serialize(report: RaceReport): string {
  return JSON.stringify(report)
}

function bodyHash(meta: EnvelopeMeta, report: RaceReport): string {
  const payload = JSON.stringify({ ...meta, report })
  return createHash('sha256').update(payload).digest('hex')
}

export interface RaceReportStore {
  put(envelope: RaceEnvelope): void
  get(reportId: string): RaceGetOutcome
  list(): RaceGetOutcome[]
  putRegression(reg: RaceRegression): void
  getRegression(badcaseId: string): RaceRegression | undefined
  regressions(): RaceRegression[]
  close(): void
}

function envelopeFromRow(row: {
  reportId: string
  schemaVersion: number
  createdAt: number
  replayOf: string | null
  rerunOfReport: string | null
  rerunOfOutcome: string | null
  body: string
  bodyHash: string
}): RaceGetOutcome {
  if (row.schemaVersion !== RACE_SCHEMA_VERSION) {
    return { kind: 'corrupt', reportId: row.reportId, reason: `unsupported_schema_version:${row.schemaVersion}` }
  }
  let report: RaceReport
  try {
    report = JSON.parse(row.body) as RaceReport
  } catch {
    return { kind: 'corrupt', reportId: row.reportId, reason: 'unparseable_body' }
  }
  const rerunOf: RaceRerunRef | null =
    row.rerunOfReport && row.rerunOfOutcome ? { reportId: row.rerunOfReport, outcomeId: row.rerunOfOutcome } : null
  const meta: EnvelopeMeta = {
    schemaVersion: row.schemaVersion,
    reportId: row.reportId,
    createdAt: row.createdAt,
    replayOf: row.replayOf,
    rerunOf,
  }
  const expected = bodyHash(meta, report)
  if (expected !== row.bodyHash)
    return { kind: 'corrupt', reportId: row.reportId, reason: 'integrity_mismatch' }
  return { kind: 'ok', envelope: { ...meta, report } }
}

// Process-scoped fallback used by tests and any runtime that has no dataDir.
// It mirrors the durable store's contract but does not survive a restart.
export function createMemoryRaceStore(): RaceReportStore {
  const reports = new Map<string, RaceEnvelope>()
  const regressions = new Map<string, RaceRegression>()
  return {
    put(envelope) {
      reports.set(envelope.reportId, structuredClone(envelope))
    },
    get(reportId) {
      const found = reports.get(reportId)
      return found ? { kind: 'ok', envelope: structuredClone(found) } : { kind: 'missing' }
    },
    list() {
      return [...reports.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((envelope) => ({ kind: 'ok' as const, envelope: structuredClone(envelope) }))
    },
    putRegression(reg) {
      regressions.set(reg.badcaseId, structuredClone(reg))
    },
    getRegression(badcaseId) {
      const found = regressions.get(badcaseId)
      return found ? structuredClone(found) : undefined
    },
    regressions() {
      return [...regressions.values()].map((r) => structuredClone(r))
    },
    close() {},
  }
}

export function createSqliteRaceStore(dataDir: string): RaceReportStore {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const file = join(dataDir, 'race.sqlite')
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
  CREATE TABLE IF NOT EXISTS race_reports (
    reportId TEXT PRIMARY KEY,
    schemaVersion INTEGER NOT NULL,
    createdAt INTEGER NOT NULL,
    replayOf TEXT,
    rerunOfReport TEXT,
    rerunOfOutcome TEXT,
    inputHash TEXT NOT NULL,
    body TEXT NOT NULL,
    bodyHash TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS race_regressions (
    badcaseId TEXT PRIMARY KEY,
    originReportId TEXT NOT NULL,
    originOutcomeId TEXT NOT NULL,
    originModelId TEXT NOT NULL,
    evaluationId TEXT,
    rerunReportId TEXT NOT NULL,
    passed INTEGER NOT NULL,
    createdAt INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_regression_rerun ON race_regressions(rerunReportId);`)

  const insertReport = db.prepare(
    `INSERT INTO race_reports(reportId,schemaVersion,createdAt,replayOf,rerunOfReport,rerunOfOutcome,inputHash,body,bodyHash)
     VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(reportId) DO UPDATE SET
       schemaVersion=excluded.schemaVersion, createdAt=excluded.createdAt,
       replayOf=excluded.replayOf, rerunOfReport=excluded.rerunOfReport,
       rerunOfOutcome=excluded.rerunOfOutcome, inputHash=excluded.inputHash,
       body=excluded.body, bodyHash=excluded.bodyHash`,
  )
  const getReport = db.prepare('SELECT * FROM race_reports WHERE reportId=?')
  const allReports = db.prepare('SELECT * FROM race_reports ORDER BY createdAt DESC, rowid DESC')
  const insertRegression = db.prepare(
    `INSERT INTO race_regressions(badcaseId,originReportId,originOutcomeId,originModelId,evaluationId,rerunReportId,passed,createdAt)
     VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(badcaseId) DO UPDATE SET
       originReportId=excluded.originReportId, originOutcomeId=excluded.originOutcomeId,
       originModelId=excluded.originModelId, evaluationId=excluded.evaluationId,
       rerunReportId=excluded.rerunReportId, passed=excluded.passed, createdAt=excluded.createdAt`,
  )
  const getRegression = db.prepare('SELECT * FROM race_regressions WHERE badcaseId=?')
  const allRegressions = db.prepare('SELECT * FROM race_regressions ORDER BY createdAt DESC, rowid DESC')

  type RegressionRow = Omit<RaceRegression, 'passed'> & { passed: number }

  return {
    put(envelope) {
      const body = serialize(envelope.report)
      const hash = bodyHash(envelope, envelope.report)
      insertReport.run(
        envelope.reportId,
        envelope.schemaVersion,
        envelope.createdAt,
        envelope.replayOf,
        envelope.rerunOf?.reportId ?? null,
        envelope.rerunOf?.outcomeId ?? null,
        envelope.report.inputHash,
        body,
        hash,
      )
    },
    get(reportId) {
      const row = getReport.get(reportId)
      if (!row) return { kind: 'missing' }
      return envelopeFromRow(row as Parameters<typeof envelopeFromRow>[0])
    },
    list() {
      const rows = allReports.all() as Parameters<typeof envelopeFromRow>[0][]
      // Corrupt and unsupported rows stay visible to the route as explicit
      // failures. Filtering them here would make damaged audit history vanish.
      return rows.map(envelopeFromRow)
    },
    putRegression(reg) {
      insertRegression.run(
        reg.badcaseId,
        reg.originReportId,
        reg.originOutcomeId,
        reg.originModelId,
        reg.evaluationId,
        reg.rerunReportId,
        reg.passed ? 1 : 0,
        reg.createdAt,
      )
    },
    getRegression(badcaseId) {
      const row = getRegression.get(badcaseId) as RegressionRow | undefined
      if (!row) return undefined
      const { passed, ...rest } = row
      return { ...rest, passed: passed === 1 }
    },
    regressions() {
      const rows = allRegressions.all() as RegressionRow[]
      return rows.map((row) => {
        const { passed, ...rest } = row
        return { ...rest, passed: passed === 1 }
      })
    },
    close() {
      db.close()
    },
  }
}
