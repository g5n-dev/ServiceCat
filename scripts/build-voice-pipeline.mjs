// This target has no WASI imports or mutable session globals. Compare the
// complete transition matrix in CI so rustc upgrades need not match bytes.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const input = 'voice/src/pipeline.rs'
const output = 'voice/pipeline.wasm'
const binding = 'server/voiceFrames.ts'
const source = readFileSync(input, 'utf8')
const types = [...source.matchAll(/wire!\((\w+)\s*\{([^}]*)\}\)/g)]
const generated =
  '// Generated from voice/src/pipeline.rs by scripts/build-voice-pipeline.mjs.\n' +
  types
    .map(
      ([, name, fields]) =>
        'export enum ' +
        name +
        ' {\n' +
        fields
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => '  ' + s + ',\n')
          .join('') +
        '}\n',
    )
    .join('')
function load(bytes) {
  const module = new WebAssembly.Module(bytes)
  assert.deepEqual(WebAssembly.Module.imports(module), [])
  return new WebAssembly.Instance(module).exports
}
const tmp = mkdtempSync(join(tmpdir(), 'sc-pipeline-'))
try {
  const file = join(tmp, 'pipeline.wasm')
  execFileSync('rustc', [
    '--edition=2024',
    '--crate-type=cdylib',
    '--target=wasm32-unknown-unknown',
    '-C',
    'opt-level=z',
    '-C',
    'panic=abort',
    '-C',
    'strip=symbols',
    '-C',
    'link-arg=-zstack-size=0',
    input,
    '-o',
    file,
  ])
  const bytes = readFileSync(file)
  const rebuilt = load(bytes)
  if (process.argv.includes('--check')) {
    assert.equal(readFileSync(binding, 'utf8'), generated)
    const checked = load(readFileSync(output))
    for (let s = 0; s < 256; s++)
      for (let f = 0; f < 256; f++)
        assert.equal(checked.step(s, f), rebuilt.step(s, f), 'frame mismatch ' + s + '/' + f)
    for (let mode = 0; mode <= 4; mode++)
      for (let evidence = 0; evidence < 256; evidence++)
        assert.equal(checked.resolve_speech(mode, evidence), rebuilt.resolve_speech(mode, evidence))
    for (const current of [0, 1, 2, 3, 4, 0xffffffff])
      for (const retiring of [0, 1, 2, 3, 4, 0xffffffff])
        assert.equal(checked.admit(current, retiring), rebuilt.admit(current, retiring))
    console.log('Rust frame transitions and checked-in module agree')
  } else {
    writeFileSync(output, bytes)
    writeFileSync(binding, generated)
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
