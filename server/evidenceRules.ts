import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Router } from 'express'
import { z } from 'zod'
import type { EvidenceReport } from '../evidence.ts'
import { measures } from '../evidenceMetrics.ts'
import { replyChecksSchema } from './replyChecks.ts'
import {
  judge,
  matchDigest,
  ruleLimits as limits,
  type Gate,
  type RuleHistory,
  type RuleRecord,
  type RuleVersion,
} from '../evidenceRules.ts'

const text = (length: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(length)
    .regex(/^[^\x00-\x1F\x7F]+$/)
const note = z
  .string()
  .trim()
  .max(limits.note)
  .regex(/^[^\x00-\x08\x0B\x0C\x0E-\x1F\x7F]*$/)
const gate = z
  .object({
    key: text(48),
    name: text(64),
    layer: text(24),
    unit: z
      .string()
      .trim()
      .max(24)
      .regex(/^[^\x00-\x1F\x7F]*$/),
    stat: z.enum(['value', 'p95']),
    scope: z.enum(['a', 'b', 'delta']),
    op: z.enum(['gte', 'lte']),
    target: z.number().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
    minN: z.int().min(1).max(limits.minN),
  })
  .strict()
const publish = z
  .object({
    base: z.uuid().nullable(),
    parent: z.uuid().optional(),
    note: note.min(1),
    gates: z.array(gate).max(limits.gates),
    checks: replyChecksSchema.optional(),
  })
  .strict()
const record = z
  .object({
    version: z.uuid(),
    run: text(64),
    other: text(64).optional(),
    revA: z.uuid(),
    revB: z.uuid().optional(),
    matchDigest: z
      .string()
      .regex(/^[\da-f]{16}$/)
      .optional(),
    note,
  })
  .strict()

const definitions = new Map(
  measures({
    id: '',
    run: '',
    at: 0,
    revision: '',
    samples: [],
    custom: [],
  }).map((m) => [m.key, m]),
)

function validate(gates: Gate[]) {
  const seen = new Map<string, Gate>()
  for (const g of gates) {
    const expected = definitions.get(g.key)
    if (expected) {
      if (g.name !== expected.name || g.layer !== expected.layer || g.unit !== expected.unit)
        throw Error('指标名称、层级或单位不匹配')
    } else if (
      !/^custom\.[\w.-]{1,40}$/.test(g.key) ||
      g.key !== 'custom.' + g.name ||
      ['__proto__', 'prototype', 'constructor'].includes(g.name)
    ) {
      throw Error('无法识别规则指标')
    }
    if (g.stat === 'p95' && g.unit !== 'ms') throw Error('仅毫秒指标可使用 P95')
    const prior = seen.get(g.key)
    if (prior && (g.layer !== prior.layer || g.unit !== prior.unit)) throw Error('指标名称、层级或单位不匹配')
    seen.set(g.key, g)
    const key = g.key + ':' + g.scope + ':' + g.stat + ':'
    if (seen.has(key + g.op)) throw Error('同一指标的相同统计范围和条件不能重复')
    seen.set(key + g.op, g)
    const min = seen.get(key + 'gte'),
      max = seen.get(key + 'lte')
    if (min && max && min.target > max.target) throw Error('指标下限不能高于上限')
  }
}

function conflict(message: string): never {
  throw Object.assign(Error(message), { status: 409 })
}

export function ruleRoutes(db: DatabaseSync, readReport: (run: string, other?: string) => EvidenceReport) {
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS evidence_rule_versions(
      seq INTEGER PRIMARY KEY CHECK(seq > 0),
      id TEXT NOT NULL UNIQUE CHECK(length(id)=36),
      doc TEXT NOT NULL CHECK(octet_length(doc)<=65536 AND json_valid(doc) AND
        (json_extract(doc,'$.id')=id AND json_extract(doc,'$.seq')=seq AND
         json_type(doc,'$.gates')='array' AND json_array_length(doc,'$.gates') <= ${limits.gates} AND
         (json_type(doc,'$.checks') IS NULL OR
          (json_type(doc,'$.checks')='array' AND json_array_length(doc,'$.checks') <= 10)) AND
         json_array_length(doc,'$.gates') + coalesce(json_array_length(doc,'$.checks'),0) > 0) IS TRUE)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS evidence_rule_records(
      seq INTEGER PRIMARY KEY,
      version TEXT NOT NULL REFERENCES evidence_rule_versions(id) ON DELETE CASCADE,
      doc TEXT NOT NULL CHECK(octet_length(doc)<=8192 AND json_valid(doc) AND
        (json_extract(doc,'$.version')=version AND json_extract(doc,'$.verdict.status') IN ('pass','fail','unknown') AND
         json_type(doc,'$.verdict.results')='array' AND json_array_length(doc,'$.verdict.results') BETWEEN 1 AND ${limits.gates}) IS TRUE)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS evidence_trim_versions AFTER INSERT ON evidence_rule_versions BEGIN
      DELETE FROM evidence_rule_versions WHERE seq <= NEW.seq - ${limits.versions};
    END;
    CREATE TRIGGER IF NOT EXISTS evidence_trim_records AFTER INSERT ON evidence_rule_records BEGIN
      DELETE FROM evidence_rule_records WHERE seq IN
        (SELECT seq FROM evidence_rule_records ORDER BY seq DESC LIMIT -1 OFFSET ${limits.records});
    END;
  `)
  const versions = db.prepare('SELECT doc FROM evidence_rule_versions ORDER BY seq DESC')
  const records = db.prepare('SELECT doc FROM evidence_rule_records ORDER BY seq DESC')
  const latest = db.prepare('SELECT id,seq FROM evidence_rule_versions ORDER BY seq DESC LIMIT 1')
  const find = db.prepare('SELECT doc FROM evidence_rule_versions WHERE id=?')
  const add = db.prepare('INSERT INTO evidence_rule_versions(seq,id,doc) VALUES(?,?,?)')
  const save = db.prepare('INSERT INTO evidence_rule_records(version,doc) VALUES(?,?)')
  function history(): RuleHistory {
    return {
      versions: versions.all().map((row) => JSON.parse(String(row.doc))),
      records: records.all().map((row) => JSON.parse(String(row.doc))),
    }
  }
  function update(write: () => void) {
    db.exec('BEGIN IMMEDIATE')
    try {
      write()
      const result = history()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const router = Router()
  router.get('/', (_req, res) => res.json(history()))
  router.post('/publish', (req, res) => {
    const { base, parent, note, gates, checks } = publish.parse(req.body)
    if (!gates.length && !checks?.length) throw Error('请至少添加一项指标门槛或回复检查')
    validate(gates)
    const result = update(() => {
      const head = latest.get()
      if (base !== (head?.id ?? null)) conflict('规则已有更新，请刷新后再发布')
      if (parent && !find.get(parent)) conflict('来源版本不存在，请刷新后重试')
      const version: RuleVersion = {
        id: randomUUID(),
        seq: Number(head?.seq ?? 0) + 1,
        parent,
        at: Date.now(),
        author: res.locals.user.name,
        note,
        gates,
        checks,
      }
      add.run(version.seq, version.id, JSON.stringify(version))
    })
    res.json(result)
  })
  router.post('/record', (req, res) => {
    const input = record.parse(req.body)
    if (input.other === input.run || !!input.other !== !!input.revB || !!input.other !== !!input.matchDigest)
      throw Error('请核对基准和对比批次信息')
    const result = update(() => {
      const row = find.get(input.version)
      if (!row) conflict('规则版本不存在，请刷新后重试')
      const version: RuleVersion = JSON.parse(String(row.doc))
      if (!version.gates.length) throw Error('此版本没有批次门槛，请使用回复质检')
      const report = readReport(input.run, input.other)
      if (
        report.run.revision !== input.revA ||
        report.other?.revision !== input.revB ||
        (input.other && input.matchDigest !== matchDigest(report.matches))
      )
        conflict('评测数据或关联已更新，请刷新后重新评测')
      const entry: RuleRecord = {
        ...input,
        id: randomUUID(),
        at: Date.now(),
        author: res.locals.user.name,
        verdict: judge(version.gates, report.metrics),
      }
      save.run(version.id, JSON.stringify(entry))
    })
    res.json(result)
  })
  return router
}
