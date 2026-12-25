// Run from the repository root. Check the static SVG subset used by docs/design.
// This build check is independent of Mermaid, Git, fonts and a browser install.
import { globSync, readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

const design = resolve('docs/design')
const errors = []
const fail = (file, reason) => errors.push(`${file} — ${reason}`)
const files = globSync('docs/design/*.svg')
const diagrams = new Map()
const embedded = new Set()
for (const file of files) {
  const svg = readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '')
  const root = svg.match(/^\s*(?:<\?xml\s[^?]*\?>\s*)?<svg\b[^>]*>/)?.[0] ?? ''
  const box =
    root
      .match(/\sviewBox=["']([^"']+)["']/)?.[1]
      .trim()
      .split(/[\s,]+/)
      .map(Number) ?? []
  if (!/\sxmlns=["']http:\/\/www\.w3\.org\/2000\/svg["']/.test(root) || !/<\/svg>\s*$/.test(svg))
    fail(file, 'expected standalone SVG')
  if (box.length !== 4 || !box.every(Number.isFinite) || box[2] <= 0 || box[3] <= 0)
    fail(file, 'invalid viewBox')
  const locale = file.match(/-(zh|en|ja)\.svg$/)?.[1]
  const lang = root.match(/\sxml:lang=["']([^"'-]+)/)?.[1]
  if (locale && lang && lang !== locale) fail(file, 'unexpected xml:lang ' + lang)
  const title = svg.match(/<title\b[^>]*>([^<]+)<\/title>/)?.[1].trim()
  const description = svg.match(/<desc\b[^>]*>([^<]+)<\/desc>/)?.[1].trim()
  if ([title, description].some((value) => !value || value === 'undefined'))
    fail(file, 'provide a title and description')
  if (!/<(?:path|rect|circle|ellipse|polygon|polyline|line|text|image|use)\b/.test(svg))
    fail(file, 'empty diagram')
  if (
    /<(?:[\w.-]+:)?(?:script|foreignObject|iframe)\b|\s(?:on\w+|xml:base)\s*=|<\?xml-stylesheet|<!DOCTYPE|@import\b/i.test(
      svg,
    )
  )
    fail(file, 'only static, self-contained SVG is allowed')

  const ids = new Set()
  diagrams.set(resolve(file), ids)
  for (const [, id] of svg.matchAll(/\sid\s*=\s*["']([^"']*)["']/g)) {
    if (!id || ids.has(id)) fail(file, 'empty or duplicate id ' + id)
    ids.add(id)
  }
  for (const [, attr, css] of svg.matchAll(
    /\b(?:href|src)\s*=\s*["']([^"']*)["']|url\(\s*["']?([^"')\s]+)["']?\s*\)/gi,
  )) {
    const target = attr ?? css
    if (target.startsWith('#')) {
      if (!ids.has(target.slice(1))) fail(file, 'missing fragment ' + target)
    } else if (!/^data:image\/(png|webp|jpeg);base64,/i.test(target))
      fail(file, 'external resource ' + target.slice(0, 80))
  }
  for (const [, list] of svg.matchAll(/\saria-(?:labelledby|describedby)=["']([^"']+)["']/g))
    for (const id of list.trim().split(/\s+/)) if (!ids.has(id)) fail(file, 'missing accessible label ' + id)
}

const readmes = new Map([
  ['README.md', 'zh'],
  ['README.en.md', 'en'],
  ['README.ja.md', 'ja'],
])
const families = new Set()
const images = new Map()
const exclude = ['**/node_modules/**', '**/target/**', 'dist/**', 'artifacts/**', 'test-results/**']
for (const file of globSync('**/*.{md,mdx,markdown}', { exclude })) {
  const md = readFileSync(file, 'utf8')
  const used = new Set()
  if (readmes.has(file)) images.set(file, used)
  for (const match of md.matchAll(/^[ \t>]*(?:`{3,}|~{3,})[ \t]*mermaid\b/gim))
    fail(
      file,
      'replace Mermaid with a static diagram near line ' + md.slice(0, match.index).split('\n').length,
    )
  for (const [, embed, alt, link] of md.matchAll(
    /(!?)\[([^\]\n]*)\]\(<?([^\s)>]+\.svg(?:[?#][^\s)>]*)?)>?(?:\s+["'][^\n]*?["'])?\s*\)/gi,
  )) {
    if (/^(?:[a-z]+:|\/\/)/i.test(link)) continue
    const [path, fragment] = link.split('#')
    const target = resolve(dirname(file), path.split('?')[0])
    if (dirname(target) !== design && !/(?:^|\/)design\//.test(link)) continue
    if (!diagrams.has(target)) fail(file, 'missing diagram ' + link)
    else if (fragment && !diagrams.get(target).has(fragment)) fail(file, 'missing fragment ' + link)
    if (!embed) continue
    if (!alt.trim()) fail(file, 'missing alt text for ' + link)
    embedded.add(target)
    used.add(basename(target))
    if (readmes.has(file)) families.add(basename(target).replace(/-(zh|en|ja)\.svg$/, '-{lang}.svg'))
  }
}
for (const file of files) if (!embedded.has(resolve(file))) fail(file, 'diagram is never embedded')
for (const [file, lang] of readmes) {
  for (const family of families) {
    const name = family.replace('{lang}', lang)
    if (!images.get(file)?.has(name)) fail(file, 'expected ' + name)
  }
}
if (!files.length) fail('docs/design', 'no diagrams found')
if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
} else console.log(`Verified ${files.length} standalone diagrams and their Markdown references`)
