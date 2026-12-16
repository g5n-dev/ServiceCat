import { createHash, randomUUID } from 'node:crypto'
import type {
  EvidenceRun,
  EvidenceRow,
  Sample,
  Match,
  MappingAdvice,
  CustomMetric,
  EvidenceReport,
} from '../evidence.ts'
import { mergeEvidenceTags, normalizeEvidenceTags } from '../evidenceTags.ts'
import { info, measureRuns, normalized } from '../evidenceMetrics.ts'

export const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
type Fragment = Pick<Sample, 'data' | 'voice' | 'local' | 'fileHash'>
export type Confirmed = Match & { left: string; right: string }
function keys(r: EvidenceRow) {
  const labels: string[] = []
  if (r.modelCallId) labels.push('modelCallId:' + r.modelCallId)
  if (r.sampleId) labels.push('sampleId:' + r.sampleId)
  if (r.traceId) labels.push('traceId:' + r.traceId)
  if (r.sessionId && r.turnId) labels.push('sessionId+turnId:' + JSON.stringify([r.sessionId, r.turnId]))
  if (r.audioId) labels.push('audioId:' + r.audioId)
  return labels
}
// Null marks an ambiguous historical key. Neither loading order nor a later
// update may give either of the old records exclusive ownership of it.
function indexSample(index: Map<string, Sample | null>, sample: Sample) {
  for (const key of keys(sample.data)) {
    const prior = index.get(key)
    index.set(key, prior === undefined || prior === sample ? sample : null)
  }
}
function unique(samples: Sample[]) {
  const index = new Map<string, Sample | null>()
  for (const s of samples) indexSample(index, s)
  return index
}
const identifiers = new Set(['modelCallId', 'sampleId', 'sessionId', 'turnId', 'traceId', 'audioId'])
export function assemble(
  old: EvidenceRun | undefined,
  run: string,
  fragments: Fragment[],
  source: string,
  custom: CustomMetric[] = [],
) {
  const next: EvidenceRun = old
    ? structuredClone(old)
    : { id: randomUUID(), run, revision: randomUUID(), at: Date.now(), samples: [], custom: [] }
  const touched = new Set<string>()
  // Only the workspace session importer can attest to a sandbox source.
  // Treat legacy runs as recorded, without relabeling any historical data.
  if (next.samples.some((s) => s.sources.includes('sandbox') !== (source === 'sandbox'))) {
    return {
      previous: old,
      source,
      next,
      added: 0,
      updated: 0,
      unchanged: 0,
      errors: ['沙盒会话须使用独立批次，请更换批次名称。'],
      touched,
    }
  }
  const known = unique(next.samples)
  const errors: string[] = []
  for (const { key, layer, direction, unit } of custom) {
    const m = next.custom.find((a) => a.key === key)
    if (m && (m.layer !== layer || m.direction !== direction || m.unit !== unit))
      errors.push('同名自定义指标定义不同 · ' + key)
    if (!m) next.custom.push({ key, layer, direction, unit })
  }
  if (next.custom.length > 32) errors.push('单批次最多 32 个自定义指标')
  let added = 0,
    updated = 0,
    unchanged = 0
  for (const [index, f] of fragments.entries()) {
    const row = { ...f.data }
    delete row.event
    delete row.timestamp
    const ks = keys(row)
    const fail = (text: string) => {
      if (errors.length < 10) errors.push('第 ' + (index + 1) + ' 条 · ' + text)
    }
    if (!ks.length) {
      fail('缺少样本 ID、链路 ID、录音 ID 或会话与轮次组合，请补充映射')
      continue
    }
    const hits = new Set(ks.flatMap((k) => known.get(k) ?? []))
    if (hits.size > 1 || ks.some((k) => known.get(k) === null)) {
      fail('多个标识分别指向不同样本，已停止合并')
      continue
    }
    const existing = hits.values().next().value
    if (row.ontologyTags !== undefined) {
      try {
        const incoming = normalizeEvidenceTags(row.ontologyTags)
        if (!incoming) delete row.ontologyTags
        else
          row.ontologyTags = existing?.data.ontologyTags
            ? mergeEvidenceTags(existing.data.ontologyTags, incoming)
            : incoming
      } catch (error) {
        fail((error as Error).message)
        continue
      }
    }
    if (
      (!existing || f.data.event !== undefined) &&
      !f.voice &&
      !Object.keys(row).some((k) => !identifiers.has(k) && row[k as keyof EvidenceRow] !== undefined)
    ) {
      fail('未识别有效观测值，请设置字段或事件映射')
      continue
    }
    if (!existing) {
      const s: Sample = { ...f, data: row, id: randomUUID(), sources: [source] }
      next.samples.push(s)
      indexSample(known, s)
      touched.add(s.id)
      added++
      continue
    }
    // Finish validation before changing the preview or the index. In particular
    // sessionId and turnId can arrive separately through different sources.
    const merged = { ...existing.data }
    if (merged.custom) merged.custom = { ...merged.custom }
    let changed = false,
      conflict = false
    for (const [key, v] of Object.entries(row)) {
      if (v === undefined || key === 'custom') continue
      const prev = existing.data[key as keyof EvidenceRow]
      if (prev === undefined || (key === 'ontologyTags' && prev !== v)) {
        Object.assign(merged, { [key]: v })
        changed = true
      } else if (prev !== v) {
        fail('字段冲突 · ' + key + '，请检查标识或改用新批次')
        conflict = true
      }
    }
    for (const [k, v] of Object.entries(row.custom ?? {})) {
      const data = (merged.custom ??= {})
      if (!Object.hasOwn(data, k)) {
        data[k] = v
        changed = true
      } else if (data[k] !== v) {
        fail('自定义指标冲突 · ' + k)
        conflict = true
      }
    }
    if (conflict) continue
    if (keys(merged).some((k) => known.has(k) && known.get(k) !== existing)) {
      fail('补齐后的标识指向多个样本，已停止合并')
      continue
    }
    if (f.voice) {
      if (
        existing.voice &&
        (existing.fileHash !== f.fileHash || existing.voice.channels !== f.voice.channels)
      ) {
        fail('同一样本已有关联录音，内容或声道设置不同')
        continue
      } else if (!existing.voice) {
        existing.voice = f.voice
        existing.fileHash = f.fileHash
        changed = true
      }
    }
    if (f.local && !existing.local) {
      existing.local = f.local
      changed = true
    }
    if (changed) {
      touched.add(existing.id)
      updated++
      existing.data = merged
      if (!existing.sources.includes(source)) existing.sources.push(source)
      indexSample(known, existing)
    } else unchanged++
  }
  if (next.samples.length > 2000) errors.push('每个批次最多 2000 个样本')
  if (!next.samples.length && !errors.length) errors.push('没有可评测的样本')
  if (added || updated) {
    next.revision = randomUUID()
    next.at = Date.now()
  }
  return { previous: old, source, next, added, updated, unchanged, errors, touched }
}

// Never align by row number, a bare session, clock proximity or text alone.
// If identifiers point at different samples, drop the entire ambiguous edge.
export function align(a: Sample[], b: Sample[]) {
  const ai = unique(a),
    bi = unique(b)
  const targets = (s: Sample, map: ReturnType<typeof unique>) => {
    const hits = new Set<Sample>()
    for (const k of keys(s.data)) {
      const found = map.get(k)
      if (found === null) return new Set<Sample>()
      if (found) hits.add(found)
    }
    return hits
  }
  const result: Match[] = []
  for (const s of a) {
    const hits = targets(s, bi)
    if (hits.size !== 1) continue
    const t = hits.values().next().value!
    const reverse = targets(t, ai)
    if (reverse.size !== 1 || !reverse.has(s)) continue
    if (s.data.sampleId && t.data.sampleId && s.data.sampleId !== t.data.sampleId) continue
    const k = keys(s.data).find((k) => bi.get(k) === t && ai.get(k) === s)
    if (k) result.push({ a: s.id, b: t.id, reason: k.split(':')[0] })
  }
  return result
}
function grams(s: Sample) {
  const text = normalized(
    s.data.reference || s.data.transcript || s.data.userText || s.data.reply || '',
  ).slice(0, 160)
  const chars = [...text]
  return new Set(chars.length < 2 ? chars : chars.slice(1).map((c, i) => chars[i] + c))
}
// Bounded inverted index. Stop very common bigrams from producing an
// all-pairs scan over 2,000 samples. Candidates never enter a score.
function candidates(a: Sample[], b: Sample[]): MappingAdvice[] {
  const index = new Map<string, number[]>()
  const sets = b.map(grams)
  const put = (token: string, i: number) => {
    if (!index.has(token)) index.set(token, [])
    const hits = index.get(token)!
    if (hits.length < 65) hits.push(i)
  }
  b.forEach((s, i) => {
    for (const token of sets[i]) put(token, i)
    if (s.data.turnId) put('turn:' + s.data.turnId, i)
    if (s.data.sessionId) put('session:' + s.data.sessionId, i)
  })
  const advice: MappingAdvice[] = []
  for (const s of a) {
    const tokens = grams(s),
      counts = new Map<number, number>()
    for (const token of tokens) {
      const hits = index.get(token) ?? []
      if (hits.length <= 64) for (const n of hits) counts.set(n, (counts.get(n) ?? 0) + 1)
    }
    for (const k of ['turn:' + s.data.turnId, 'session:' + s.data.sessionId])
      for (const n of index.get(k) ?? []) if (!counts.has(n)) counts.set(n, 0)
    const found: MappingAdvice[] = []
    for (const [i, n] of counts) {
      const t = b[i]
      const sameTurn = s.data.turnId && s.data.turnId === t.data.turnId
      const sameSession = s.data.sessionId && s.data.sessionId === t.data.sessionId
      const similarity = Math.round((200 * n) / Math.max(1, tokens.size + sets[i].size))
      if (similarity < 28 && !sameTurn && !sameSession) continue
      found.push({
        a: s.id,
        b: t.id,
        similarity,
        reason: sameTurn ? '轮次编号相同' : sameSession ? '会话编号相同' : '文本片段相似',
      })
    }
    advice.push(...found.sort((x, y) => y.similarity - x.similarity).slice(0, 2))
  }
  return advice.sort((x, y) => y.similarity - x.similarity).slice(0, 60)
}
export function compare(a: EvidenceRun, b?: EvidenceRun, links: Confirmed[] = []): EvidenceReport {
  const matches: Match[] = []
  const left = new Set<string>(),
    right = new Set<string>()
  if (b) {
    // A confirmed pair must stay visible and reversible if either dataset
    // later gains another identifier. Keep ambiguity checks on the full sets.
    const aIds = new Set(a.samples.map((s) => s.id)),
      bIds = new Set(b.samples.map((s) => s.id))
    for (const link of links) {
      const match =
        link.left === a.id && link.right === b.id
          ? link
          : link.right === a.id && link.left === b.id
            ? { a: link.b, b: link.a }
            : undefined
      if (!match || left.has(match.a) || right.has(match.b)) continue
      if (!aIds.has(match.a) || !bIds.has(match.b)) continue
      left.add(match.a)
      right.add(match.b)
      matches.push({ a: match.a, b: match.b, reason: '人工确认' })
    }
    for (const match of align(a.samples, b.samples)) {
      if (left.has(match.a) || right.has(match.b)) continue
      left.add(match.a)
      right.add(match.b)
      matches.push(match)
    }
  }
  const advice = b
    ? candidates(
        a.samples.filter((s) => !left.has(s.id)),
        b.samples.filter((s) => !right.has(s.id)),
      )
    : []
  return {
    run: info(a),
    other: b && info(b),
    matches,
    advice,
    a: a.samples,
    b: b?.samples ?? [],
    metrics: measureRuns(a, b, matches),
  }
}
