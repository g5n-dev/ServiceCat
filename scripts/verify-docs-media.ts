// Validate every local image referenced by the README and documentation.
// Historical before/after evidence is allowed; missing and empty files are not.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const docs = join(root, 'docs')
function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return markdownFiles(path)
    return entry.isFile() && entry.name.endsWith('.md') ? [path] : []
  })
}
const documents = [join(root, 'README.md'), join(root, 'README.en.md'), join(root, 'README.ja.md'), ...markdownFiles(docs)]
const references: { doc: string; source: string; path: string; bytes: number }[] = []
const missing: { doc: string; source: string; path: string }[] = []
const empty: { doc: string; source: string; path: string }[] = []
for (const doc of documents) {
  const text = readFileSync(doc, 'utf8')
  const sources = [
    ...[...text.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((match) => match[1]),
    ...[...text.matchAll(/<img\s+[^>]*src=["']([^"']+)/g)].map((match) => match[1]),
  ]
  for (const raw of sources) {
    const source = raw.trim().split(/\s+/)[0].replace(/^<|>$/g, '')
    if (/^(https?:|data:|#)/.test(source)) continue
    const path = resolve(dirname(doc), source.split('#')[0].split('?')[0])
    const item = { doc: relative(root, doc), source, path: relative(root, path) }
    if (!path.startsWith(root + '/') || !statSafe(path)) {
      missing.push(item)
      continue
    }
    const bytes = statSync(path).size
    references.push({ ...item, bytes })
    if (!bytes) empty.push(item)
  }
}
function statSafe(path: string) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
const summary = {
  documents: documents.length,
  references: references.length + missing.length,
  uniqueMedia: new Set(references.map((item) => item.path)).size,
  missing: missing.length,
  empty: empty.length,
}
console.log(JSON.stringify(summary, null, 2))
for (const item of [...missing, ...empty]) console.error(`${item.doc}: ${item.source}`)
if (missing.length || empty.length) process.exitCode = 1
