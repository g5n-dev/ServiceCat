import { parseNumber } from '../knowledgeNumber.ts'

// Split the original publication, not the overlapping search passages. In
// particular, a passage boundary cannot create a shorter product name.
// A dot between digits, a hostname or a model number stays inside the clause.
function* sentences(text: string) {
  let start = 0
  for (const mark of text.matchAll(/[。！？；!?;\r\n]+|[.．](?=\s|$)/gu)) {
    const end = mark.index + mark[0].length
    yield { body: text.slice(start, mark.index), start, end }
    start = end
  }
  if (start < text.length) yield { body: text.slice(start), start, end: text.length }
}

function copyKey(body: string) {
  const line = body.trim()
  if (line.length < 2 || line.length > 680) return
  const value = line
    .normalize('NFKC')
    .replace(/^(?:您好|你好),\s*/u, '')
    .replace(/[ \t]+/gu, ' ')
    .replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, '')
  if (!/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(value)) return
  // Only equate an explicit, terminal warranty duration. Keep product,
  // qualifications, negations, model separators and units significant.
  const warranty =
    /^(.{2,100}?)(?:质保|保修)(?:期(?:限)?|时长)?(?:为|是|:)?(\d{1,3}|[零〇一二两三四五六七八九十百]{1,6})(年|个月)$/u.exec(
      value,
    )
  if (warranty) {
    const count = parseNumber(warranty[2])
    if (count !== undefined && count > 0)
      return 'w:' + warranty[1] + ':' + count * (warranty[3] === '年' ? 12 : 1)
  }
  return 's:' + value
}

type Source = { due: number; keys: Set<string> }

// In memory only, one entry per distinct clause of a live, opted-in
// document. Remove its references on replacement, withdrawal or deletion.
export function pauseCopies() {
  const documents = new Map<string, Source>()
  const sources = new Map<string, Set<Source>>()
  let earliest = Infinity
  // A replay cannot deliver an answer that expired while it was yielding.
  // Cache the next boundary, scanning only opted-in documents and only
  // after a change or when the clock leaves the cached interval.
  let window: { start: number; end: number } | undefined
  function nextPause(now: number) {
    if (window && window.start <= now && now < window.end) return window.end
    let end = Infinity
    for (const { due } of documents.values()) if (due > now) end = Math.min(end, due)
    window = { start: now, end }
    return end
  }
  function remove(id: string) {
    const prior = documents.get(id)
    if (!prior) return
    window = undefined
    documents.delete(id)
    for (const key of prior.keys) {
      const group = sources.get(key)!
      group.delete(prior)
      if (!group.size) sources.delete(key)
    }
    if (!documents.size) earliest = Infinity
  }
  function add(id: string, content: string, due: number) {
    const source: Source = { due, keys: new Set() }
    for (const { body } of sentences(content)) {
      const key = copyKey(body)
      if (!key || source.keys.has(key)) continue
      source.keys.add(key)
      let group = sources.get(key)
      if (!group) sources.set(key, (group = new Set()))
      group.add(source)
    }
    window = undefined
    documents.set(id, source)
    earliest = Math.min(earliest, due)
  }
  function filter(text: string, now: number) {
    if (!text || now < earliest) return text
    let kept = ''
    let cursor = 0
    for (const { body, start, end } of sentences(text)) {
      const key = copyKey(body)
      const group = key && sources.get(key)
      if (!group) continue
      for (const entry of group) {
        if (entry.due > now) continue
        kept += text.slice(cursor, start)
        cursor = end
        break
      }
    }
    return cursor ? kept + text.slice(cursor) : text
  }
  return { add, remove, filter, nextPause, unrestricted: () => documents.size === 0 }
}
