// Validate every local image referenced by the README and documentation.
// Historical before/after evidence is allowed; missing and empty files are not.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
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
const documents = [
  join(root, 'README.md'),
  join(root, 'README.en.md'),
  join(root, 'README.ja.md'),
  ...markdownFiles(docs),
]
const references: { doc: string; source: string; path: string; bytes: number }[] = []
const missing: { doc: string; source: string; path: string }[] = []
const empty: { doc: string; source: string; path: string }[] = []
for (const doc of documents) {
  const text = readFileSync(doc, 'utf8')
  const sources = [
    ...[...text.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((match) => match[1]),
    ...[...text.matchAll(/<img\s+[^>]*src=["']([^"']+)/g)].map((match) => match[1]),
    ...[...text.matchAll(/<source\s+[^>]*srcset=["']([^"']+)/g)].flatMap((match) =>
      match[1].startsWith('data:') ? [] : match[1].split(','),
    ),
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
function distHash() {
  const hash = createHash('sha256')
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile()) {
        hash.update(relative(join(root, 'dist'), path))
        hash.update(readFileSync(path))
      }
    }
  }
  visit(join(root, 'dist'))
  return hash.digest('hex')
}
const mediaManifestIssues: string[] = []
const manifestPath = join(docs, 'harness-media-manifest.json')
if (!statSafe(manifestPath)) {
  mediaManifestIssues.push('missing harness-media-manifest.json')
} else {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    buildHash?: string
    records?: { path?: string; buildHash?: string; videoSource?: string }[]
  }
  const currentBuildHash = distHash()
  if (manifest.buildHash !== currentBuildHash)
    mediaManifestIssues.push('manifest buildHash differs from current dist')
  const records = Array.isArray(manifest.records) ? manifest.records : []
  for (const record of records) {
    if (record.buildHash !== currentBuildHash)
      mediaManifestIssues.push(`stale buildHash: ${record.path ?? '<missing path>'}`)
  }
  for (const output of ['approval.gif', 'voice.gif']) {
    const path = `docs/showcase/${output}`
    const record = records.find((item) => item.path === path)
    if (!record) {
      mediaManifestIssues.push(`unregistered current GIF: ${path}`)
      continue
    }
    if (!record.videoSource) mediaManifestIssues.push(`GIF missing videoSource: ${path}`)
    const gifPath = join(root, path)
    if (!statSafe(gifPath) || statSync(gifPath).size === 0)
      mediaManifestIssues.push(`missing/empty GIF: ${path}`)
    const sourcePath = record.videoSource ? join(root, record.videoSource) : ''
    // Raw .work videos are intentionally not committed. When present locally,
    // the registered GIF must not predate its current-build source.
    if (
      sourcePath &&
      statSafe(sourcePath) &&
      statSafe(gifPath) &&
      statSync(gifPath).mtimeMs < statSync(sourcePath).mtimeMs
    )
      mediaManifestIssues.push(`GIF predates current video source: ${path}`)
  }
}

const summary = {
  documents: documents.length,
  references: references.length + missing.length,
  uniqueMedia: new Set(references.map((item) => item.path)).size,
  missing: missing.length,
  empty: empty.length,
  mediaManifestIssues: mediaManifestIssues.length,
}
console.log(JSON.stringify(summary, null, 2))
for (const item of [...missing, ...empty]) console.error(`${item.doc}: ${item.source}`)
for (const issue of mediaManifestIssues) console.error(issue)
if (missing.length || empty.length || mediaManifestIssues.length) process.exitCode = 1
