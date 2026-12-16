import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Router } from 'express'
import { z } from 'zod'
import type { EvidenceReport } from '../evidence.ts'
import type { RuleVersion } from '../evidenceRules.ts'
import type { Review } from '../replyChecks.ts'
import {
  comparable,
  difference,
  fitPreference,
  predict,
  type PairExample,
  type PreferenceBoard,
  type PreferenceVote,
  type RewardModel,
} from '../preference.ts'
import type { User } from './auth.ts'

const hash = (s: unknown) => createHash('sha256').update(JSON.stringify(s)).digest('hex')
const key = z.string().trim().min(1).max(64)
const input = z.object({ run: key, other: key, revA: z.uuid(), revB: z.uuid(), version: z.uuid() }).strict()
const vote = input.extend({
  a: z.uuid(),
  b: z.uuid(),
  choice: z.enum(['a', 'b', 'tie', 'neither']),
  reason: z
    .string()
    .trim()
    .max(180)
    .regex(/^[^\x00-\x1F\x7F]*$/),
  previous: z.uuid().nullable(),
})
const train = input.extend({
  fingerprint: z.string().length(64),
  minTrain: z.int().min(3).max(1000),
  minTest: z.int().min(2).max(500),
  target: z.int().min(50).max(100),
})
const release = input.extend({ id: z.uuid().nullable(), previous: z.uuid().nullable() })
function conflict(): never {
  throw Object.assign(Error('偏好或样本已更新，请刷新后重试'), { status: 409 })
}
export function preferenceRoutes(db: DatabaseSync, report: (a: string, b: string) => EvidenceReport) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS evidence_votes(
  id TEXT PRIMARY KEY CHECK(length(id)=36), version TEXT NOT NULL REFERENCES evidence_rule_versions(id) ON DELETE CASCADE,
  lo TEXT NOT NULL,hi TEXT NOT NULL, lo_rev TEXT NOT NULL, hi_rev TEXT NOT NULL,
  a TEXT NOT NULL, b TEXT NOT NULL, reviewer TEXT NOT NULL, author TEXT NOT NULL CHECK(length(author) BETWEEN 1 AND 128),
  choice TEXT NOT NULL CHECK(choice IN ('a','b','tie','neither')), reason TEXT NOT NULL CHECK(length(reason)<=180), at INTEGER NOT NULL,
  CHECK(lo<hi AND length(lo)=36 AND length(hi)=36 AND length(lo_rev)=36 AND length(hi_rev)=36 AND length(a)=36 AND length(b)=36 AND a<>b),
  UNIQUE(version,lo,hi,lo_rev,hi_rev,a,b,reviewer)
 ) STRICT;
 CREATE TRIGGER IF NOT EXISTS trim_evidence_votes AFTER INSERT ON evidence_votes BEGIN
 DELETE FROM evidence_votes WHERE rowid IN (SELECT rowid FROM evidence_votes ORDER BY rowid DESC LIMIT -1 OFFSET 2000);
 END;
 CREATE TABLE IF NOT EXISTS evidence_rewards(
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  version TEXT NOT NULL REFERENCES evidence_rule_versions(id) ON DELETE CASCADE,
  active INTEGER NOT NULL DEFAULT 0 CHECK(active IN(0,1)),
  doc TEXT NOT NULL CHECK(octet_length(doc)<=4096 AND json_valid(doc) AND
   (json_extract(doc,'$.id')=id AND json_extract(doc,'$.version')=version AND json_type(doc,'$.weights')='array' AND json_array_length(doc,'$.weights') BETWEEN 1 AND 10) IS TRUE)
 ) STRICT;
 CREATE UNIQUE INDEX IF NOT EXISTS one_reward ON evidence_rewards(version) WHERE active=1;
 CREATE TRIGGER IF NOT EXISTS trim_evidence_rewards AFTER INSERT ON evidence_rewards BEGIN
 DELETE FROM evidence_rewards WHERE rowid IN (SELECT rowid FROM evidence_rewards WHERE active=0 ORDER BY rowid DESC LIMIT -1 OFFSET 20);
 END;`)
  const read = db.prepare(
    'SELECT * FROM evidence_votes WHERE version=? AND lo=? AND hi=? AND lo_rev=? AND hi_rev=? ORDER BY rowid DESC',
  )
  const insert = db.prepare('INSERT INTO evidence_votes VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
  const router = Router()
  const swap = (s: PreferenceVote['choice']) => (s === 'a' ? 'b' : s === 'b' ? 'a' : s)
  function board(
    body: z.infer<typeof input>,
    user: User,
    action?: {
      vote?: z.infer<typeof vote>
      train?: z.infer<typeof train>
      release?: z.infer<typeof release>
    },
  ): PreferenceBoard {
    const r = report(body.run, body.other)
    if (!r.other || r.run.revision !== body.revA || r.other.revision !== body.revB) conflict()
    const row = db.prepare('SELECT doc FROM evidence_rule_versions WHERE id=?').get(body.version)
    if (!row) conflict()
    const { checks = [] }: RuleVersion = JSON.parse(String(row.doc))
    if (!checks.some((c) => c.enabled !== false)) throw Error('请先启用回复检查项')
    const reverse = r.run.id > r.other.id
    const [lo, hi] = reverse ? [r.other, r.run] : [r.run, r.other]
    const scope = [body.version, lo.id, hi.id, lo.revision, hi.revision]
    const pairs = comparable(r)
    const index = new Map(pairs.map((p) => [p.x.id, p.y.id]))
    const key = read.all(...scope)
    if (action?.vote) {
      const v = action.vote
      if (index.get(v.a) !== v.b) conflict()
      const [a, b] = reverse ? [v.b, v.a] : [v.a, v.b]
      const old = key.find((x) => x.a === a && x.b === b && x.reviewer === user.id)
      if ((old?.id ?? null) !== v.previous) conflict()
      if (old) db.prepare('DELETE FROM evidence_votes WHERE id=?').run(String(old.id))
      insert.run(
        randomUUID(),
        ...scope,
        a,
        b,
        user.id,
        user.name,
        reverse ? swap(v.choice) : v.choice,
        v.reason,
        Date.now(),
      )
    }
    const votes: PreferenceVote[] = []
    const majority = new Map<string, number>()
    for (const raw of action?.vote ? read.all(...scope) : key) {
      const a = String(reverse ? raw.b : raw.a),
        b = String(reverse ? raw.a : raw.b)
      if (index.get(a) !== b) continue
      const choice = raw.choice as PreferenceVote['choice']
      const entry = {
        id: String(raw.id),
        a,
        b,
        choice: reverse ? swap(choice) : choice,
        author: String(raw.author),
        at: Number(raw.at),
        reason: String(raw.reason),
        mine: raw.reviewer === user.id,
      }
      votes.push(entry)
      majority.set(a, (majority.get(a) ?? 0) + (entry.choice === 'a' ? 1 : entry.choice === 'b' ? -1 : 0))
    }
    const reviews = new Map<string, Review>()
    for (const item of db
      .prepare(
        `SELECT doc FROM evidence_reviews WHERE version=? AND run_id IN (?,?)
        AND json_type(doc,'$.documentScope') IS NULL ORDER BY rowid DESC`,
      )
      .all(body.version, lo.id, hi.id)) {
      const review: Review = JSON.parse(String(item.doc))
      if (
        review.revision === (review.run === lo.run ? lo.revision : hi.revision) &&
        !reviews.has(review.sample)
      )
        reviews.set(review.sample, review)
    }
    const models: RewardModel[] = db
      .prepare('SELECT doc,active FROM evidence_rewards WHERE version=? ORDER BY rowid DESC')
      .all(body.version)
      .map((m) => ({ ...JSON.parse(String(m.doc)), active: !!m.active }))
    const live = models.find((m) => m.active)
    const choices: PreferenceBoard['choices'] = {}
    // Count a question once across annotators and repeated rows. Contradictory
    // duplicates or distinct reply pairs for one prompt are not a holdout.
    const dataset = new Map<string, PairExample | null>()
    for (const { x, y, group } of pairs) {
      const score = majority.get(x.id)
      if (!live && !score) continue
      const features = difference(checks, x, y, reviews)
      if (live) {
        const s = predict(live.weights, features)
        choices[x.id] = Math.abs(s) < 0.0001 ? 'tie' : s > 0 ? 'a' : 'b'
      }
      if (!score || !features.some(Boolean)) continue
      const winner = score > 0 ? 1 : -1
      const prior = dataset.get(group)
      if (prior === undefined) dataset.set(group, { features, winner })
      else if (!prior || prior.features.some((f, i) => f * prior.winner !== features[i] * winner))
        dataset.set(group, null)
    }
    const learn: PairExample[] = [],
      test: PairExample[] = []
    for (const [group, p] of dataset)
      if (p) (parseInt(hash(group).slice(0, 8), 16) % 4 === 0 ? test : learn).push(p)
    const fingerprint = hash([scope, votes.map((v) => v.id), learn, test, models[0]?.id, live?.id])
    const t = action?.train
    if (t) {
      if (fingerprint !== t.fingerprint) conflict()
      if (learn.length < t.minTrain || test.length < t.minTest) throw Error('有效训练或留出问题数不足')
      const weights = fitPreference(learn)
      const accuracy = (w: number[]) =>
        (test.filter((p) => predict(w, p.features) * p.winner > 0.0001).length * 100) / test.length
      const actual = accuracy(weights),
        baseline = accuracy(weights.map(() => 1))
      const candidate: RewardModel = {
        id: randomUUID(),
        at: Date.now(),
        author: user.name,
        version: t.version,
        weights,
        train: learn.length,
        test: test.length,
        accuracy: actual,
        baseline,
        target: t.target,
        minTrain: t.minTrain,
        minTest: t.minTest,
        eligible: actual >= t.target && actual >= baseline && (!live || actual >= accuracy(live.weights)),
        active: false,
        fingerprint,
      }
      db.prepare('INSERT INTO evidence_rewards(id,version,doc) VALUES(?,?,?)').run(
        candidate.id,
        candidate.version,
        JSON.stringify(candidate),
      )
    }
    const pub = action?.release
    if (pub) {
      if ((live?.id ?? null) !== pub.previous) conflict()
      const next = models.find((m) => m.id === pub.id)
      if (pub.id && !next?.eligible) throw Error('此版本未达到发布条件')
      db.prepare('UPDATE evidence_rewards SET active=0 WHERE version=?').run(pub.version)
      if (next)
        db.prepare('UPDATE evidence_rewards SET active=1,doc=? WHERE id=?').run(
          JSON.stringify({ ...next, activatedAt: Date.now(), activatedBy: user.name }),
          next.id,
        )
    }
    if (t || pub) return board(body, user)
    return {
      models,
      votes,
      fingerprint,
      train: learn.length,
      test: test.length,
      total: pairs.length,
      excluded: majority.size - learn.length - test.length,
      choices,
    }
  }
  router.post('/', (req, res) => res.json(board(input.parse(req.body), res.locals.user)))
  for (const [path, schema] of [
    ['vote', vote],
    ['train', train],
    ['release', release],
  ] as const) {
    router.post('/' + path, (req, res) => {
      const body = schema.parse(req.body)
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = board(body, res.locals.user, { [path]: body })
        db.exec('COMMIT')
        res.json(result)
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    })
  }
  return router
}
