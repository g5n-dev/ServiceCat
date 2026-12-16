import { ontologyLimits } from './ontology.ts'

const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
// Count code points before normalizing, including one separator per array
// boundary. Bound even duplicate-only input and padding that would disappear.
const rawLimit = 4096
const tooLong = '本体标签原始输入最多 4096 个字符'
const invalid = '本体标签必须是文本或一维文本数组'
function collect(value: unknown, result = new Map<string, string>()) {
  if (value === undefined) return result
  const chunks = Array.isArray(value) ? value : [value]
  let remaining = rawLimit - Math.max(0, chunks.length - 1)
  if (remaining < 0) throw new Error(tooLong)
  for (const raw of chunks) {
    if (typeof raw !== 'string') throw new Error(invalid)
    if (raw.length > remaining * 2) throw new Error(tooLong)
    remaining -= [...raw].length
    if (remaining < 0) throw new Error(tooLong)
    // Validate before trimming. A newline or a bidi override can otherwise
    // change how the tag is displayed or make it appear to be a different tag.
    if (unsafe.test(raw)) throw new Error('本体标签不能包含控制字符、隐藏字符或换行')
    for (const part of raw.normalize('NFKC').split(/[|,;、]/u)) {
      const tag = part.trim().replace(/\s+/gu, ' ')
      if (!tag) continue
      if (tag.length > ontologyLimits.name * 2 || [...tag].length > ontologyLimits.name)
        throw new Error('单个本体标签最多 80 个字符')
      const key = tag.toLowerCase()
      if (result.has(key)) continue
      if (result.size >= ontologyLimits.tagsPerTurn) throw new Error('每个样本最多 12 个本体标签')
      result.set(key, tag)
    }
  }
  return result
}

export function splitEvidenceTags(value?: string): string[] {
  return [...collect(value).values()]
}

// A stored report normally contains one delimited string. Keep the full
// parser for arrays, irregular spacing and anything close to a limit. UTF-16
// lengths are conservative here: the fallback counts Unicode code points.
type Visitor = (key: string, label: string) => void
function readTags(value: string, visit?: Visitor) {
  if (typeof value !== 'string' || value.length > rawLimit) return
  const basic = !/[^a-zA-Z0-9_.:| \u3400-\u4dbf\u4e00-\u9fff-]/u.test(value)
  if (!basic) {
    if (unsafe.test(value)) return
    value = value.normalize('NFKC')
    if (/[,;、]|[^\S ]/u.test(value)) return
  }
  if (value.includes(' ') && /(^|\|) | ( |$|\|)/.test(value)) return
  // In the basic alphabet case conversion preserves length and boundaries.
  // For other scripts fold each label individually, after normalization.
  const needsFold = !basic || /[A-Z]/.test(value)
  const folded = !visit && basic && needsFold
  const tags = (folded ? value.toLowerCase() : value).split('|')
  if (tags.length > ontologyLimits.tagsPerTurn) return
  for (const tag of tags) if (!tag || tag.length > ontologyLimits.name) return
  const keys = folded || !needsFold ? tags : tags.map((tag) => tag.toLowerCase())
  let count = 0
  for (let i = 0; i < keys.length; i++) {
    if (keys.indexOf(keys[i]) !== i) continue
    count++
    visit?.(keys[i], tags[i])
  }
  return count
}

// Validate the entire row before notifying the caller. Keep the first
// spelling and the same key order as the import parser.
export function visitEvidenceTags(value: string | undefined, visit?: Visitor): number {
  if (value === undefined) return 0
  const count = readTags(value, visit)
  if (count !== undefined) return count
  const parsed = collect(value)
  if (visit) for (const [key, label] of parsed) visit(key, label)
  return parsed.size
}

export function countEvidenceTags(value?: string) {
  return visitEvidenceTags(value)
}

export function normalizeEvidenceTags(value: unknown): string {
  return [...collect(value).values()].join('|')
}

// Preserve the original spelling and order. Replaying a subset, even with
// reordered or differently cased aliases, must not invalidate saved reviews.
export function mergeEvidenceTags(previous?: string, incoming?: string): string {
  return [...collect(incoming, collect(previous)).values()].join('|')
}
