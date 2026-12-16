import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { EvidenceRun } from '../evidence.ts'
import type { OriginEntry, TagReviewEvent, TagTrace } from '../evidenceOntology.ts'
import type { User } from './auth.ts'
import type { Decision, Exception, Write } from './evidenceReviewTypes.ts'
import { matchesScope, uncovered } from './evidenceScope.ts'

// Store the import cursor with the live decision. It must survive pruning
// the audit feed and be independent of wall time and sibling lock changes.
export function reviewAudit(db: DatabaseSync) {
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const table of ['evidence_ontology', 'evidence_ontology_sample']) {
      if (
        !db
          .prepare('PRAGMA table_info(' + table + ')')
          .all()
          .some((row) => row.name === 'review_seq')
      )
        db.exec(`ALTER TABLE ${table} ADD COLUMN review_seq INTEGER NOT NULL DEFAULT 0 CHECK(review_seq>=0)`)
    }
    if (
      !db
        .prepare('PRAGMA table_info(evidence_ontology)')
        .all()
        .some((row) => row.name === 'member_seq')
    )
      db.exec(`ALTER TABLE evidence_ontology ADD COLUMN member_seq BLOB
        CHECK(member_seq IS NULL OR (action<>'reset' AND length(member_seq) BETWEEN 4 AND 8000 AND length(member_seq)%4=0))`)
    db.exec(`
      CREATE TABLE IF NOT EXISTS evidence_tag_audit(
        id INTEGER PRIMARY KEY,
        batch TEXT NOT NULL CHECK(length(batch)=36),
        tag BLOB NOT NULL CHECK(length(tag)=32),
        sample TEXT NOT NULL CHECK(sample='' OR length(sample)=36),
        version TEXT NOT NULL CHECK(length(version)=36),
        revision TEXT NOT NULL CHECK(length(revision)=36),
        seq INTEGER NOT NULL CHECK(seq>=0),
        actor TEXT NOT NULL CHECK(length(actor)=36),
        author TEXT NOT NULL CHECK(length(author) BETWEEN 1 AND 64),
        at INTEGER NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('confirm','ignore','reset','accept')),
        node TEXT, fingerprint TEXT,
        CHECK(action<>'accept' OR sample<>''),
        CHECK(CASE WHEN action='confirm' OR (action='accept' AND node IS NOT NULL) THEN node IS NOT NULL AND length(node)=32
          AND fingerprint IS NOT NULL AND length(fingerprint)=64 ELSE node IS NULL AND fingerprint IS NULL END)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS evidence_tag_audit_lookup ON evidence_tag_audit(batch,tag,sample,id DESC);
      CREATE TRIGGER IF NOT EXISTS evidence_tag_audit_limit AFTER INSERT ON evidence_tag_audit
        WHEN (SELECT count(*) FROM evidence_tag_audit)>5000
        BEGIN DELETE FROM evidence_tag_audit WHERE id=(SELECT min(id) FROM evidence_tag_audit); END;
      CREATE TRIGGER IF NOT EXISTS evidence_tag_audit_remove AFTER DELETE ON evidence WHEN OLD.name<>''
        BEGIN DELETE FROM evidence_tag_audit WHERE batch=json_extract(OLD.doc,'$.id'); END;
      COMMIT;`)
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  const put = db.prepare(`INSERT INTO evidence_tag_audit
    (batch,tag,sample,version,revision,seq,actor,author,at,action,node,fingerprint)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
  const recent = db.prepare(`SELECT sample,author,at,action,node FROM evidence_tag_audit
    WHERE batch=? AND tag=? AND sample IN ('',?) ORDER BY id DESC LIMIT 20`)
  const digest = (id: string, key: string) => createHash('sha256').update(id).update(key).digest()

  // Exactly one event per committed action, including reset. Never copy
  // sample contents or raw labels into the ledger.
  function record(
    run: EvidenceRun,
    key: string,
    value: Write,
    user: User,
    revision: string,
    at: number,
    seq: number,
  ) {
    put.run(
      run.id,
      digest(run.id, key),
      value.sampleId ?? '',
      run.revision,
      revision,
      seq,
      user.id,
      user.name,
      at,
      value.action,
      value.nodeId ?? null,
      value.nodeRevision ?? null,
    )
  }
  function read(batch: string, key: string, sample: string): TagReviewEvent[] {
    return recent.all(batch, digest(batch, key), sample).map((row) => ({
      scope: row.sample ? 'sample' : 'default',
      action: row.action as TagReviewEvent['action'],
      by: String(row.author),
      at: Number(row.at),
      ...(row.node && { nodeId: String(row.node) }),
    }))
  }
  return { record, read }
}

// Samples retain their original positions as assemble() only appends to a
// batch. Use that position, never the order of filtered or paired rows.
// Cursors explain changes only. Scope digests still decide membership.
export function acceptCursor(run: EvidenceRun, id: string, decision: Decision, seq: number) {
  const index = run.samples.findIndex((s) => s.id === id)
  if (index < 0) throw Error('样本已变化，请重新核对')
  const data = Buffer.alloc(Math.max((index + 1) * 4, decision.member_seq?.length ?? 0))
  if (decision.member_seq) data.set(decision.member_seq)
  data.writeUInt32LE(seq, index * 4)
  return data
}

function cursor(run: EvidenceRun, id: string, decision: Decision | Exception) {
  if ('member_seq' in decision && decision.member_seq) {
    const offset = run.samples.findIndex((s) => s.id === id) * 4
    if (offset >= 0 && offset + 4 <= decision.member_seq.length)
      return Buffer.from(decision.member_seq).readUInt32LE(offset) || decision.review_seq
  }
  return decision.review_seq
}

export function explainReview(
  run: EvidenceRun,
  sample: string,
  position: number,
  decision: Decision | Exception | undefined,
  entityChanged: boolean,
  entries: OriginEntry[],
  history: TagReviewEvent[],
): TagTrace {
  const baseline = decision && cursor(run, sample, decision)
  const origins = entries
    .map((entry) => ({
      ...entry,
      changed: baseline !== undefined && entry.seq > baseline,
    }))
    .reverse()
  // Scope checks are authoritative even for upgraded batches with incomplete
  // field origins. A hint must never activate, revoke or renew a decision.
  function reason(): TagTrace['reason'] {
    if (!decision) return 'unreviewed'
    if (entityChanged) return 'entity'
    if (decision.batch !== run.id) return 'unknown'
    if (decision.version === run.revision) return 'current'
    if (!decision.scope) return 'unknown'
    const valid =
      'sample' in decision
        ? matchesScope(run, sample, decision.scope)
        : !uncovered(run, [sample], decision.scope).length
    if (valid) return 'current'
    if (origins.some((o) => o.changed && o.created)) return 'new-sample'
    if (origins.some((o) => o.changed && o.tags?.includes(position))) return 'new-label'
    return origins.some((o) => o.changed) ? 'changed' : 'unknown'
  }
  return { reason: reason(), origins, history }
}
