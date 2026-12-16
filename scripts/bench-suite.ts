// Sequential subprocesses isolate databases, clocks, warm-up and browser state.
// stdout contains a single machine-readable report, progress goes to stderr.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { arch, cpus, platform, release, totalmem } from 'node:os'
import { count } from './bench-local.ts'

const repeats = count(process.argv[2], 3, 'repeats')
assert.ok(process.argv.length <= 3 && repeats <= 10, 'Usage: bench:performance [repeats 1..10]')
const started = new Date()
function run(script: string, ...args: (number | string)[]): unknown {
  console.error([script, ...args].join(' '))
  const output = execFileSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/' + script + '.ts', ...args.map(String)],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )
  return JSON.parse(output)
}
const samples = Array.from({ length: repeats }, (_, i) => {
  console.error(`Run ${i + 1}/${repeats}`)
  return {
    orders: [1, 16, 64].map((workers) => run('bench', 400, workers)),
    nested: run('bench', 400, 16, '--nested'),
    stream: run('bench-events', 60),
    reviews: run('bench-reviews'),
    browser: [1, 4].map((pairs) => run('bench-browser', 25, pairs)),
  }
})
const longConversation = run('bench-browser', 100, 1)
console.log(
  JSON.stringify(
    {
      started,
      finished: new Date(),
      machine: {
        node: process.version,
        platform: platform(),
        release: release(),
        arch: arch(),
        cpu: cpus()[0].model,
        cores: cpus().length,
        memoryBytes: totalmem(),
      },
      samples,
      longConversation,
    },
    null,
    2,
  ),
)
