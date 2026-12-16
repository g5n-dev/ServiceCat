import { captureScope, installScopes, uncovered } from './evidenceScope.ts'
import { acceptCursor, reviewAudit } from './evidenceTrace.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { EvidenceRun } from '../evidence.ts'
import type { User } from './auth.ts'

import type { Decision, Exception, Write } from './evidenceReviewTypes.ts'
export type { Decision, Exception, Write } from './evidenceReviewTypes.ts'

export function reviewConflict() {
  return Object.assign(Error('标签或批次已更新，请刷新后重试'), { status: 409 })
}

// One budget for the default row (also the optimistic lock) and all of its
// exceptions. Restoring inheritance removes the exception, never the lock.
const limit = 5000
const quota = `(SELECT count(*) FROM evidence_ontology) + (SELECT count(*) FROM evidence_ontology_sample) >= ${limit}`
const binding = `
  run TEXT NOT NULL CHECK(length(run) BETWEEN 1 AND 64),
  label_key TEXT NOT NULL CHECK(length(label_key) BETWEEN 1 AND 240),
  batch TEXT NOT NULL CHECK(length(batch)=36),
  version TEXT NOT NULL CHECK(length(version)=36),
  node TEXT, fingerprint TEXT,
  author TEXT NOT NULL CHECK(length(author) BETWEEN 1 AND 64),
  at INTEGER NOT NULL`
const constraint = `CHECK(CASE WHEN action='confirm' THEN node IS NOT NULL AND length(node)=32 AND node NOT GLOB '*[^0-9a-f]*'
  AND fingerprint IS NOT NULL AND length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'
  ELSE node IS NULL AND fingerprint IS NULL END)`

export function evidenceDecisions(db: DatabaseSync) {
  // Existing installations already have the parent table and the original
  // parent-only limit. Its rows and revision tokens continue to work.
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS evidence_ontology(
      ${binding},
      revision TEXT NOT NULL CHECK(length(revision)=36),
      action TEXT NOT NULL CHECK(action IN ('confirm','ignore','reset')),
      PRIMARY KEY(run,label_key), ${constraint}
    ) STRICT;
    CREATE INDEX IF NOT EXISTS evidence_ontology_reverse ON evidence_ontology(node,fingerprint,run);
    CREATE TRIGGER IF NOT EXISTS evidence_ontology_remove AFTER DELETE ON evidence
      BEGIN DELETE FROM evidence_ontology WHERE run=OLD.name; END;
    CREATE TABLE IF NOT EXISTS evidence_ontology_sample(
      ${binding},
      sample TEXT NOT NULL CHECK(length(sample)=36 AND sample NOT GLOB '*[^0-9a-f-]*'),
      action TEXT NOT NULL CHECK(action IN ('confirm','ignore')),
      PRIMARY KEY(run,label_key,sample),
      FOREIGN KEY(run,label_key) REFERENCES evidence_ontology(run,label_key) ON DELETE CASCADE,
      ${constraint}
    ) STRICT;
    CREATE INDEX IF NOT EXISTS evidence_ontology_sample_reverse ON evidence_ontology_sample(node,fingerprint,run);
    CREATE TRIGGER IF NOT EXISTS evidence_ontology_group_limit BEFORE INSERT ON evidence_ontology
      WHEN ${quota}
        AND NOT EXISTS(SELECT 1 FROM evidence_ontology WHERE run=NEW.run AND label_key=NEW.label_key)
      BEGIN SELECT RAISE(ABORT,'外部标签处置已达上限，请清理旧批次'); END;
    CREATE TRIGGER IF NOT EXISTS evidence_ontology_sample_limit BEFORE INSERT ON evidence_ontology_sample
      WHEN ${quota}
        AND NOT EXISTS(SELECT 1 FROM evidence_ontology_sample
          WHERE run=NEW.run AND label_key=NEW.label_key AND sample=NEW.sample)
      BEGIN SELECT RAISE(ABORT,'外部标签处置已达上限，请清理旧批次'); END;
  `)
  installScopes(db)
  const audit = reviewAudit(db)
  const parents = db.prepare('SELECT * FROM evidence_ontology WHERE run=?')
  const children = db.prepare('SELECT * FROM evidence_ontology_sample WHERE run=? ORDER BY label_key,sample')
  // At most twelve keys, in two indexed reads regardless of the number of
  // sibling decisions. Bind the list once per statement, including Unicode keys.
  const byKeys = 'WHERE run=? AND label_key IN (SELECT value FROM json_each(?))'
  const selectedParents = db.prepare('SELECT * FROM evidence_ontology ' + byKeys)
  const selectedChildren = db.prepare('SELECT * FROM evidence_ontology_sample ' + byKeys + ' AND sample=?')
  const current = db.prepare('SELECT * FROM evidence_ontology WHERE run=? AND label_key=?')
  const single = db.prepare('SELECT * FROM evidence_ontology_sample WHERE run=? AND label_key=? AND sample=?')
  const samples = db.prepare(
    'SELECT * FROM evidence_ontology_sample WHERE run=? AND label_key=? ORDER BY sample',
  )
  const save =
    db.prepare(`INSERT INTO evidence_ontology(run,label_key,batch,version,revision,action,node,fingerprint,author,at,scope,review_seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run,label_key) DO UPDATE SET
      batch=excluded.batch,version=excluded.version,revision=excluded.revision,action=excluded.action,member_seq=NULL,
      node=excluded.node,fingerprint=excluded.fingerprint,author=excluded.author,at=excluded.at,scope=excluded.scope,review_seq=excluded.review_seq`)
  const bump = db.prepare('UPDATE evidence_ontology SET revision=? WHERE run=? AND label_key=?')
  const extend = db.prepare(
    'UPDATE evidence_ontology SET revision=?,scope=?,member_seq=? WHERE run=? AND label_key=?',
  )
  const saveSample =
    db.prepare(`INSERT INTO evidence_ontology_sample(run,label_key,batch,version,sample,action,node,fingerprint,author,at,scope,review_seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run,label_key,sample) DO UPDATE SET
      batch=excluded.batch,version=excluded.version,action=excluded.action,
      node=excluded.node,fingerprint=excluded.fingerprint,author=excluded.author,at=excluded.at,scope=excluded.scope,review_seq=excluded.review_seq`)
  const remove = db.prepare('DELETE FROM evidence_ontology_sample WHERE run=? AND label_key=? AND sample=?')
  // Both forms use the existing node-first indexes. Only the explicit
  // document review also needs candidates from earlier fingerprints.
  const reverse = (condition: string) =>
    db.prepare(`SELECT run FROM (
      SELECT run,at FROM evidence_ontology WHERE node=?${condition}
      UNION ALL SELECT run,at FROM evidence_ontology_sample WHERE node=?${condition}
    ) GROUP BY run ORDER BY MAX(at) DESC,run`)
  const lookup = reverse(' AND fingerprint=?')
  const versions = reverse('')

  function index(parentRows: Decision[], childRows: Exception[]) {
    const defaults = new Map(parentRows.map((row) => [row.label_key, row]))
    const exceptions = new Map<string, Exception[]>()
    for (const row of childRows) {
      const list = exceptions.get(row.label_key) ?? []
      list.push(row)
      exceptions.set(row.label_key, list)
    }
    return { defaults, exceptions }
  }
  function history(run: string) {
    return index(parents.all(run) as Decision[], children.all(run) as Exception[])
  }
  function forGroup(run: string, key: string) {
    return {
      decision: current.get(run, key) as Decision | undefined,
      exceptions: samples.all(run, key) as Exception[],
    }
  }
  function forSample(run: string, sample: string, keys: string[]) {
    if (!keys.length) return index([], [])
    const labels = JSON.stringify(keys)
    return index(
      selectedParents.all(run, labels) as Decision[],
      selectedChildren.all(run, labels, sample) as Exception[],
    )
  }
  function linked(id: string, revision: string, includePrevious = false) {
    const matches = includePrevious ? versions.all(id, id) : lookup.all(id, revision, id, revision)
    return matches.map((row) => String(row.run))
  }
  function trace(run: EvidenceRun, key: string, sample: string, revision: string | null) {
    const parent = current.get(run.run, key) as Decision | undefined
    if ((parent?.revision ?? null) !== revision) throw reviewConflict()
    const child = single.get(run.run, key, sample) as Exception | undefined
    return {
      decision: child ?? (parent?.action === 'reset' ? undefined : parent),
      history: audit.read(run.id, key, sample),
    }
  }
  // Called inside BEGIN IMMEDIATE, after validating sample membership and
  // the current batch and node versions. Every sibling shares the same lock.
  function write(
    run: EvidenceRun,
    key: string,
    value: Write,
    user: User,
    sampleIds: string[],
    seq: number,
    nodeRevision: (id: string) => string | undefined,
    requestedSample?: string,
  ) {
    const name = run.run
    const before = current.get(name, key) as Decision | undefined
    if ((before?.revision ?? null) !== value.revision) throw reviewConflict()
    const revision = randomUUID()
    const now = Date.now()
    const args = [name, key, run.id, run.revision] as const
    const details = [value.action, value.nodeId ?? null, value.nodeRevision ?? null, user.name, now] as const
    let event = value
    if (value.action === 'accept') {
      // Extend the existing default by exactly one pending member. A stale
      // override still masks the default and must be resolved separately.
      const id = value.sampleId
      if (
        !id ||
        !before?.scope ||
        before.batch !== run.id ||
        before.action === 'reset' ||
        (before.node && nodeRevision(before.node) !== before.fingerprint) ||
        single.get(name, key, id)
      )
        throw reviewConflict()
      const pending = new Set(uncovered(run, sampleIds, before.scope))
      if (!pending.delete(id)) throw reviewConflict()
      const approved = sampleIds.filter((s) => !pending.has(s))
      extend.run(revision, captureScope(run, approved), acceptCursor(run, id, before, seq), name, key)
      if (before.node && before.fingerprint)
        event = { ...value, nodeId: before.node, nodeRevision: before.fingerprint }
    } else if (value.sampleId) {
      // Updating an exception must not refresh a stale default, change its
      // attribution, or silently apply it to newly imported samples.
      if (before) bump.run(revision, name, key)
      else save.run(...args, revision, 'reset', null, null, user.name, now, null, 0)
      if (value.action === 'reset') {
        if (!remove.run(name, key, value.sampleId).changes) throw reviewConflict()
      } else saveSample.run(...args, value.sampleId, ...details, captureScope(run, [value.sampleId]), seq)
    } else {
      if (value.action === 'reset' && (!before || before.action === 'reset')) throw reviewConflict()
      save.run(
        ...args,
        revision,
        ...details,
        value.action === 'reset' ? null : captureScope(run, sampleIds),
        seq,
      )
    }
    audit.record(run, key, event, user, revision, now, seq)
    const exceptions = requestedSample ? single.all(name, key, requestedSample) : samples.all(name, key)
    return { decision: current.get(name, key) as Decision, exceptions: exceptions as Exception[] }
  }
  return { history, forGroup, forSample, linked, write, trace }
}
