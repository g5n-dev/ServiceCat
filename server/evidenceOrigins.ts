import type { DatabaseSync } from 'node:sqlite'
import { fields, type EvidenceRun, type Field, type Sample } from '../evidence.ts'
import type { OriginEntry } from '../evidenceOntology.ts'
import { splitEvidenceTags } from '../evidenceTags.ts'
import { ontologyLimits } from '../ontology.ts'

const keys = Object.keys(fields) as Field[]
const samplesPerRun = 2000
const customLimit = 32
// Assembly is additive. Even one import per new field, tag or pseudo-field
// fits this bound. A repeated tag or source on its own creates no entry.
const maxEntries = keys.length - 1 + ontologyLimits.tagsPerTurn + customLimit + 2
type Added = [names: string[], tags: number[] | null, created: number]
type Delta = [id: string, ...added: Added]
type Stored = [seq: number, source: string, at: number, ...added: Added]

function added(previous: Sample | undefined, sample: Sample): Delta | undefined {
  const before = previous?.data
  const names: string[] = []
  let tags: number[] | null = null
  for (const key of keys) {
    const value = sample.data[key]
    if (value === undefined) continue
    if (key === 'ontologyTags') {
      if (before?.ontologyTags === sample.data.ontologyTags) continue
      // A tag's text never leaves the sample. The importer preserves prior
      // spellings and positions when merging additional tags.
      const seen = new Set(splitEvidenceTags(before?.ontologyTags).map((v) => v.toLowerCase()))
      const positions = splitEvidenceTags(sample.data.ontologyTags).flatMap((tag, i) =>
        seen.has(tag.toLowerCase()) ? [] : [i],
      )
      if (!positions.length) continue
      tags = positions
    } else if (before?.[key] !== undefined) continue
    names.push(key)
  }
  if (sample.data.custom) {
    const custom = Object.entries(sample.data.custom)
    if (custom.length > customLimit) throw Error('单批次最多 32 个自定义指标')
    for (const [key, value] of custom) {
      if (value === undefined) continue
      if (before?.custom && Object.hasOwn(before.custom, key) && before.custom[key] !== undefined) continue
      if (!/^[\w.-]{1,40}$/.test(key)) throw Error('自定义指标名称无效')
      names.push('custom.' + key)
    }
  }
  if (sample.voice !== undefined && previous?.voice === undefined) names.push('voice')
  if (sample.local !== undefined && previous?.local === undefined) names.push('local')
  if (names.length) return [sample.id, names, tags, previous ? 0 : 1]
}

export function evidenceOrigins(db: DatabaseSync) {
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS evidence_origin_clock (
      run TEXT PRIMARY KEY REFERENCES evidence(name) ON DELETE CASCADE CHECK(length(run) BETWEEN 1 AND 64),
      seq INTEGER NOT NULL CHECK(seq BETWEEN 1 AND ${samplesPerRun * maxEntries})
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS evidence_origins (
      run TEXT NOT NULL REFERENCES evidence_origin_clock(run) ON DELETE CASCADE,
      sample TEXT NOT NULL CHECK(length(sample)=36),
      entries TEXT NOT NULL CHECK(octet_length(entries)<=32768 AND json_valid(entries)
        AND json_type(entries)='array' AND json_array_length(entries) BETWEEN 1 AND ${maxEntries}),
      PRIMARY KEY(run,sample)
    ) STRICT, WITHOUT ROWID;
  `)
  const current = db.prepare('SELECT seq FROM evidence_origin_clock WHERE run=?')
  const tick = db.prepare(`INSERT INTO evidence_origin_clock(run,seq) VALUES(?,1)
    ON CONFLICT(run) DO UPDATE SET seq=seq+1 RETURNING seq`)
  // One bulk write, with no lookup of earlier logs in JS. The first three
  // positions in each stored tuple are shared by the entire import.
  const write = db.prepare(`INSERT INTO evidence_origins(run,sample,entries)
    SELECT ?, value->>0, json_array(json_array(CAST(? AS INTEGER), ?, CAST(? AS INTEGER), value->1, value->2, value->>3))
    FROM json_each(?) WHERE true
    ON CONFLICT(run,sample) DO UPDATE SET entries=json_insert(entries,'$[#]',excluded.entries->0)`)
  const lookup = db.prepare('SELECT entries FROM evidence_origins WHERE run=? AND sample=?')

  function clock(run: string): number {
    return Number(current.get(run)?.seq ?? 0)
  }
  // Called after the evidence upsert, in the very same transaction. Never
  // backfill a legacy field from the sample's unordered source list.
  function append(
    previous: EvidenceRun | undefined,
    next: EvidenceRun,
    touched: ReadonlySet<string>,
    source: string,
  ): void {
    if (!touched.size || previous?.revision === next.revision) return
    if (next.samples.length > samplesPerRun) throw Error('每个批次最多 2000 个样本')
    if (!source || source.length > 64 || /[\x00-\x1f\x7f]/.test(source)) throw Error('无效的来源')
    const prior = new Map(previous?.samples.map((s) => [s.id, s]))
    const changes: Delta[] = []
    for (const sample of next.samples) {
      if (!touched.has(sample.id)) continue
      const delta = added(prior.get(sample.id), sample)
      if (delta) changes.push(delta)
    }
    if (!changes.length) return
    const seq = tick.get(next.run)!.seq
    write.run(next.run, seq, source, next.at, JSON.stringify(changes))
  }
  function read(run: string, sampleId: string): OriginEntry[] {
    const row = lookup.get(run, sampleId)
    if (!row) return []
    const entries = JSON.parse(String(row.entries)) as Stored[]
    return entries.map(([seq, source, at, fields, tags, created]) => ({
      seq,
      source,
      at,
      fields,
      ...(tags && { tags }),
      ...(created && { created: true }),
    }))
  }
  return { clock, append, read }
}
