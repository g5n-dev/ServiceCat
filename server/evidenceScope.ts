import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { EvidenceRun } from '../evidence.ts'
import { collectTags } from '../evidenceOntology.ts'

// Sample IDs and source provenance are part of the reviewed evidence. Stored
// rows are immutable snapshots: assembly clones before appending new fields.
// Unrelated batch metadata and the report's paired sample order are excluded.
const bytes = 32
const cache = new WeakMap<EvidenceRun, Map<string, Buffer>>()
function digests(run: EvidenceRun) {
  let map = cache.get(run)
  if (!map) {
    map = new Map()
    for (const sample of run.samples) {
      const digest = createHash('sha256')
        .update(JSON.stringify([run.id, sample]))
        .digest()
      map.set(sample.id, digest)
    }
    cache.set(run, map)
  }
  return map
}

export function captureScope(run: EvidenceRun, ids: string[]) {
  const samples = digests(run)
  return Buffer.concat(
    ids.map((id) => {
      const digest = samples.get(id)
      if (!digest) throw Error('样本已变化，请重新核对')
      return digest
    }),
  )
}
export function uncovered(run: EvidenceRun, ids: string[], scope: Uint8Array) {
  const values = new Set<string>()
  const data = Buffer.from(scope.buffer, scope.byteOffset, scope.byteLength)
  for (let i = 0; i < data.length; i += bytes) values.add(data.toString('hex', i, i + bytes))
  const samples = digests(run)
  return ids.filter((id) => {
    const digest = samples.get(id)
    return !digest || !values.has(digest.toString('hex'))
  })
}
export function matchesScope(run: EvidenceRun, id: string, scope: Uint8Array) {
  return digests(run).get(id)?.equals(scope) === true
}

// Add one bounded column per existing decision. Backfill from the *original*
// document only when BOTH its identity and revision still match. A legacy
// decision which has already expired must never acquire a fresh scope.
export function installScopes(db: DatabaseSync) {
  const group = 'evidence_ontology',
    sample = 'evidence_ontology_sample'
  const missing = (table: string) =>
    !db
      .prepare('PRAGMA table_info(' + table + ')')
      .all()
      .some((c) => c.name === 'scope')
  if (!missing(group) && !missing(sample)) return
  db.exec('BEGIN IMMEDIATE')
  try {
    if (missing(group))
      db.exec(`ALTER TABLE evidence_ontology ADD COLUMN scope BLOB
      CHECK(scope IS NULL OR (action<>'reset' AND length(scope) BETWEEN 32 AND 64000 AND length(scope)%32=0))`)
    if (missing(sample))
      db.exec(`ALTER TABLE evidence_ontology_sample ADD COLUMN scope BLOB
      CHECK(scope IS NULL OR length(scope)=32)`)
    const runs =
      db.prepare(`SELECT DISTINCT run FROM evidence_ontology WHERE action<>'reset' AND scope IS NULL
      UNION SELECT DISTINCT run FROM evidence_ontology_sample WHERE scope IS NULL`)
    const read = db.prepare('SELECT doc FROM evidence WHERE name=?')
    const parents = db.prepare(`SELECT label_key FROM evidence_ontology WHERE run=? AND batch=? AND version=?
      AND action<>'reset' AND scope IS NULL`)
    const children = db.prepare(
      `SELECT label_key,sample FROM evidence_ontology_sample WHERE run=? AND batch=? AND version=? AND scope IS NULL`,
    )
    const save = db.prepare('UPDATE evidence_ontology SET scope=? WHERE run=? AND label_key=?')
    const saveSample = db.prepare(
      'UPDATE evidence_ontology_sample SET scope=? WHERE run=? AND label_key=? AND sample=?',
    )
    for (const row of runs.all()) {
      const found = read.get(row.run)
      if (!found) continue
      const run = JSON.parse(String(found.doc)) as EvidenceRun
      const args = [run.run, run.id, run.revision] as const
      const defaults = parents.all(...args)
      const overrides = children.all(...args)
      const keys = new Set([...defaults, ...overrides].map((d) => String(d.label_key)))
      if (!keys.size) continue
      const groups = collectTags(run.run, run.samples, keys)
      for (const item of defaults) {
        const ids = groups.get(String(item.label_key))?.sampleIds
        if (ids?.length) save.run(captureScope(run, ids), run.run, item.label_key)
      }
      for (const item of overrides) {
        const id = String(item.sample)
        if (groups.get(String(item.label_key))?.sampleIds.includes(id))
          saveSample.run(captureScope(run, [id]), run.run, item.label_key, id)
      }
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
