// Run only from a trusted checkout. The control is a local immutable git archive.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
const base = '12c3bc53f2f1c51eb592a1440ccda13a09d69c4d'
const dir = mkdtempSync(join(tmpdir(), 'sc-protection-'))
const n = 200,
  repetitions = 9
const ready = '您好，欢迎致电服务中心，'
const tail = '请说。'
async function lane(root) {
  const load = (file) => import(pathToFileURL(join(root, 'server', file + '.ts')))
  const { createRuntime } = await load('runtime'),
    { seed } = await load('seed')
  const state = seed(false)
  const session = {
    id: 'session',
    agentId: 'mia',
    name: 'test',
    channel: 'sim',
    status: 'active',
    messages: [],
    intents: [],
    createdAt: 1,
    updatedAt: 1,
  }
  state.sessions = [session]
  state.models = [
    { id: 'mock', model: 'mock', name: 'mock', provider: 'openai', kind: 'chat', active: true, stream: true },
  ]
  let early = 0,
    first = 0,
    begin = 0
  const runtime = createRuntime({
    state,
    save() {},
    emit() {},
    decrypt: () => assert.fail(),
    async generate({ onToken, messages }) {
      assert.equal(messages.length, 17)
      const prior = early
      onToken(ready, 'stream')
      assert.equal(early, prior + 1, 'first phrase should not wait for the end of generation')
      onToken(tail, 'stream')
      return { text: ready + tail, inputTokens: 12, outputTokens: 2 }
    },
  })
  const fixture = Array.from({ length: 15 }, (_, i) => ({
    id: 'old' + i,
    role: i % 2 ? 'user' : 'assistant',
    text: i % 2 ? '页面没有反应，可以继续帮我看看吗？' : '您可以先回到首页，再打开右上角的菜单。',
    createdAt: i,
  }))
  return {
    run: async () => {
      first = 0
      let total = 0
      for (let i = 0; i < n; i++) {
        session.messages = fixture.slice()
        session.intents = []
        const count = early
        begin = performance.now()
        await runtime.send(
          session.id,
          '这样接下来该怎么办',
          [],
          undefined,
          undefined,
          (_id, _turn, phrase) => {
            first += performance.now() - begin
            assert.equal(phrase, ready)
            early++
            return true
          },
        )
        total += performance.now() - begin
        assert.equal(early, count + 1)
        assert.equal(session.messages.at(-1).text, ready + tail)
      }
      return { firstUs: +((first * 1000) / n).toFixed(3), turnUs: +((total * 1000) / n).toFixed(3) }
    },
    close: runtime.close,
  }
}
try {
  const tar = join(dir, 'base.tar')
  execFileSync('git', ['archive', '--output', tar, base, 'server', ':(top,glob)*.ts', 'package.json'])
  execFileSync('tar', ['-xf', tar, '-C', dir])
  symlinkSync(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'), 'dir')
  const variants = [await lane(dir), await lane(process.cwd())]
  const batches = [[], []]
  try {
    for (const v of variants) await v.run()
    for (let i = 0; i < repetitions; i++)
      for (const slot of i % 2 ? [1, 0] : [0, 1]) batches[slot].push(await variants[slot].run())
  } finally {
    for (const v of variants) v.close()
  }
  const median = (rows, k) => rows.map((x) => x[k]).sort((a, b) => a - b)[Math.floor(rows.length / 2)]
  const summarize = (rows) => ({
    firstUs: median(rows, 'firstUs'),
    turnUs: median(rows, 'turnUs'),
    batches: rows,
  })
  console.log(
    JSON.stringify(
      {
        base,
        node: process.version,
        n,
        repetitions,
        scope:
          'per-turn mean, median across alternating batches; 16-message context, mock streamed SIM response, no I/O, default policy',
        control: summarize(batches[0]),
        current: summarize(batches[1]),
      },
      null,
      2,
    ),
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
