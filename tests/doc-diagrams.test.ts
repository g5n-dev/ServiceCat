import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

test('文档图可独立加载，三种语言的入口均嵌入配套图，深层文档按所在目录解析路径', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'servicecat-diagrams-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const write = (path: string, text: string) => writeFileSync(join(cwd, path), text)
  const check = () =>
    spawnSync(process.execPath, [resolve('scripts/check-doc-diagrams.mjs')], { cwd, encoding: 'utf8' })

  mkdirSync(join(cwd, 'docs/design'), { recursive: true })
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" aria-labelledby="t">
    <title id="t">Playback</title><desc>One queue</desc>
    <rect id="queue" width="5" height="10"/><use href="#queue" x="15"/>
  </svg>`
  for (const lang of ['zh', 'en', 'ja']) {
    write(`docs/design/audio-${lang}.svg`, svg)
    write(lang === 'zh' ? 'README.md' : `README.${lang}.md`, `![Audio](docs/design/audio-${lang}.svg)`)
  }
  write('docs/design/load.svg', svg)
  write('docs/guide.md', '![Load](./design/load.svg) [Queue](design/load.svg#queue)')
  const valid = check()
  assert.equal(valid.status, 0, valid.stderr)

  write('README.ja.md', '![Audio](docs/design/audio-en.svg)')
  write('docs/design/audio-ja.svg', svg.replace('<svg ', '<svg xml:lang="en" aria-describedby="lost" '))
  write(
    'docs/guide.md',
    '![Load](./design/load.svg) [Queue](design/load.svg#gone) ![](docs/design/lost.svg)\n\n~~~mermaid',
  )
  write(
    'docs/design/load.svg',
    svg.replace(
      '</svg>',
      `
    <script>run()</script><image href="https://example.org/image.png"/>
    <path id="queue" fill="url(#absent)"/>
  </svg>`,
    ),
  )
  write('docs/design/audio-en.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0 1"></svg>')
  const broken = check()
  assert.equal(broken.status, 1)
  for (const issue of [
    'expected audio-ja.svg',
    'unexpected xml:lang en',
    'missing accessible label lost',
    'diagram is never embedded',
    'missing fragment design/load.svg#gone',
    'missing diagram docs/design/lost.svg',
    'missing alt text',
    'Mermaid with a static diagram near line 3',
    'only static',
    'external resource',
    'duplicate id queue',
    'missing fragment #absent',
    'invalid viewBox',
    'title and description',
    'empty diagram',
  ])
    assert.ok(broken.stderr.includes(issue), `Expected ${issue}\n${broken.stderr}`)
})
