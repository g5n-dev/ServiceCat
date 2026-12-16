import { createHash, type Hash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ReviewCapacity } from '../replyChecks.ts'

export const reviewLimit = 500

type Member = {
  version: string
  runId: string
  revision: string
  sample: string
}
type Removal = Member & {
  id: string
  run: string
  seq: number
  manual: string | null
  manualAt: number | null
  ai: number
  documents: number
}
type Vote = {
  id: string
  version: string
  lo: string
  hi: string
  lo_rev: string
  hi_rev: string
  a: string
  b: string
}

const key = (version: string, run: string, revision: string, sample: string) =>
  JSON.stringify([version, run, revision, sample])

// Match preferenceRoutes: only the newest ordinary review is considered.
// One vote may reference two removals, and one review may have many voters.
function associations(db: DatabaseSync, removed: Removal[], digest: Hash) {
  const latest = new Map<string, string>()
  for (const row of removed) {
    if (!row.documents) latest.set(key(row.version, row.runId, row.revision, row.sample), row.id)
  }
  const voted = new Set<string>()
  let votes = 0
  if (!latest.size) return { voted, votes }

  // The ledger is bounded at 2,000 votes. Never select reasons or reviewer
  // identities. A replacement vote has a new ID even for an identical choice.
  const ballot = db.prepare(`WITH touched AS (SELECT value FROM json_each(?))
    SELECT id,version,lo,hi,lo_rev,hi_rev,a,b FROM evidence_votes
    WHERE a IN touched OR b IN touched ORDER BY rowid`)
  const related = []
  for (const row of ballot.iterate(JSON.stringify(removed.map((r) => r.sample)))) {
    const v = row as Vote
    const left = key(v.version, v.lo, v.lo_rev, v.a)
    const right = key(v.version, v.hi, v.hi_rev, v.b)
    if (latest.has(left) || latest.has(right)) related.push({ v, left, right })
  }
  if (!related.length) return { voted, votes }

  // A later normal check in the retained suffix supersedes the old result.
  // Apply the offset before filtering scoped checks, just like the trim trigger.
  const kept = db.prepare(`SELECT version,run_id AS runId,json_extract(doc,'$.revision') AS revision,
    json_extract(doc,'$.sample') AS sample FROM
      (SELECT version,run_id,doc FROM evidence_reviews ORDER BY rowid LIMIT -1 OFFSET ?)
    WHERE json_type(doc,'$.documentScope') IS NULL`)
  for (const raw of kept.iterate(removed.length)) {
    const row = raw as Member
    latest.delete(key(row.version, row.runId, row.revision, row.sample))
  }
  const needed = new Set<string>()
  for (const { v, left, right } of related) {
    if (latest.has(left) || latest.has(right)) needed.add(v.lo).add(v.hi)
  }
  if (!needed.size) return { voted, votes }

  // Manual unlink deletes its ballots in the same transaction. Appending
  // evidence leaves the old ballots in storage, so validate BOTH revisions.
  const revisions = new Map<string, string>()
  const current = db.prepare(`SELECT json_extract(doc,'$.id') AS id,
    json_extract(doc,'$.revision') AS revision FROM evidence WHERE name<>''`)
  for (const row of current.iterate()) {
    const id = String(row.id)
    if (needed.delete(id)) revisions.set(id, String(row.revision))
    if (!needed.size) break
  }
  for (const { v, left, right } of related) {
    if (revisions.get(v.lo) !== v.lo_rev || revisions.get(v.hi) !== v.hi_rev) continue
    const a = latest.get(left)
    const b = latest.get(right)
    if (!a && !b) continue
    if (a) voted.add(a)
    if (b) voted.add(b)
    // A single pass over the vote primary keys counts each vote once.
    votes++
    digest.update(JSON.stringify([v, a, b]))
  }
  return { voted, votes }
}

// The caller owns the snapshot. Repeat inside BEGIN IMMEDIATE before inserting
// any reviews so a confirmation is valid only for this exact removal set.
export function reviewRetention(db: DatabaseSync, identity: unknown, incoming: number): ReviewCapacity {
  const used = Number(db.prepare('SELECT count(*) AS n FROM evidence_reviews').get()!.n)
  const evict = Math.max(0, used + incoming - reviewLimit)
  const digest = createHash('sha256').update(JSON.stringify([identity, reviewLimit, used, incoming]))
  const result: ReviewCapacity = {
    limit: reviewLimit,
    used,
    incoming,
    evict,
    manual: 0,
    ai: 0,
    documents: 0,
    voted: 0,
    votes: 0,
    revision: '',
    groups: [],
  }
  if (evict) {
    const removed = db
      .prepare(
        `SELECT r.id,r.run_id AS runId,r.version,v.seq,
      json_extract(r.doc,'$.run') AS run,json_extract(r.doc,'$.revision') AS revision,
      json_extract(r.doc,'$.sample') AS sample,json_extract(r.doc,'$.manual.status') AS manual,
      json_extract(r.doc,'$.manual.at') AS manualAt,json_type(r.doc,'$.model') IS 'text' AS ai,
      json_type(r.doc,'$.documentScope') IS NOT NULL AS documents
      FROM evidence_reviews r JOIN evidence_rule_versions v ON v.id=r.version
      ORDER BY r.rowid LIMIT ?`,
      )
      .all(evict) as Removal[]
    const { voted, votes } = associations(db, removed, digest)
    result.votes = votes
    const groups = new Map<string, ReviewCapacity['groups'][number]>()
    for (const row of removed) {
      const id = row.runId + ':' + row.version
      let group = groups.get(id)
      if (!group) {
        group = { run: row.run, version: row.seq, count: 0, manual: 0, ai: 0, documents: 0, voted: 0 }
        groups.set(id, group)
      }
      group.count++
      group.manual += Number(!!row.manual)
      group.ai += row.ai
      group.documents += row.documents
      group.voted += Number(voted.has(row.id))
      digest.update(JSON.stringify(row))
    }
    result.groups = [...groups.values()]
    for (const group of result.groups) {
      result.manual += group.manual
      result.ai += group.ai
      result.documents += group.documents
      result.voted += group.voted
    }
  }
  result.revision = digest.digest('hex')
  return result
}
