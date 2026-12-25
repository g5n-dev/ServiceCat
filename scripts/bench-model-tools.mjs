// Synthetic protocol work only. Keep inference, network and browser load out.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chat } from '../server/model-transport.ts'

const base = '12c3bc53f2f1c51eb592a1440ccda13a09d69c4d'
const name = 'get_order_details'
const tools = [
  {
    name,
    description: '查询订单',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
      additionalProperties: false,
    },
  },
]
const messages = [{ role: 'user', content: 'SC20260519 这一笔现在怎样了' }]
const connection = {
  config: {
    provider: 'openai',
    model: 'local',
    baseUrl: 'http://127.0.0.1:1/v1',
    timeoutMs: 2000,
    maxTokens: 512,
    stream: true,
  },
  key: '',
}
const sse = (choice) => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n'
const end = (reason) => sse({ delta: {}, finish_reason: reason }) + 'data: [DONE]\n\n'
const plain = Buffer.from(sse({ delta: { content: '查询' } }).repeat(16) + end('stop'))

function fragmented(n) {
  let frame = ''
  for (let index = 0; index < n; index++) {
    const args = JSON.stringify({ order_id: 'SC20260519' })
    for (const [j, value] of [args.slice(0, 9), args.slice(9, 16), args.slice(16)].entries()) {
      const fn = { ...(j ? {} : { name }), arguments: value }
      const part = { index, ...(j ? {} : { id: 'c' + index, type: 'function' }), function: fn }
      frame += sse({ delta: { tool_calls: [part] } })
    }
  }
  return Buffer.from(frame + end('tool_calls'))
}

const rounds = 9,
  iterations = 1500
function lane(read, calls = 0) {
  const payload = calls ? fragmented(calls) : plain
  const samples = []
  async function run(n) {
    globalThis.fetch = async () => new Response(payload, { headers: { 'content-type': 'text/event-stream' } })
    let tokens = 0
    const input = {
      messages,
      signal: new AbortController().signal,
      onToken: () => tokens++,
      ...(calls ? { tools } : {}),
    }
    global.gc()
    const start = performance.now()
    for (let i = 0; i < n; i++) {
      const data = await read(connection, input)
      assert.equal(data.toolCalls?.length ?? 0, calls)
    }
    const elapsed = performance.now() - start
    assert.equal(tokens, calls ? 0 : n * 16)
    if (n === iterations) samples.push(Number(((elapsed * 1000) / n).toFixed(3)))
  }
  return {
    run,
    summary: () => ({ samples, medianUs: samples.toSorted((a, b) => a - b)[Math.floor(rounds / 2)] }),
  }
}

async function compare(a, b) {
  await a.run(500)
  await b.run(500)
  for (let i = 0; i < rounds; i++) for (const item of i % 2 ? [b, a] : [a, b]) await item.run(iterations)
  return [a.summary(), b.summary()]
}

if (!global.gc) throw Error('Run node --expose-gc --import tsx scripts/bench-model-tools.mjs')
const dir = mkdtempSync(join(tmpdir(), 'servicecat-model-tools-'))
const original = globalThis.fetch
try {
  mkdirSync(join(dir, 'server'))
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
  // Only load the fixed reference. Never fall back to comparing HEAD to itself.
  for (const path of [
    'models.ts',
    'recognition.ts',
    'server/modelError.ts',
    'server/minimax.ts',
    'server/model-transport.ts',
  ])
    writeFileSync(join(dir, path), execFileSync('git', ['show', base + ':' + path]))
  const { chat: old } = await import(pathToFileURL(join(dir, 'server/model-transport.ts')).href)
  const [before, after] = await compare(lane(old), lane(chat))
  const [one, eight] = await compare(lane(chat, 1), lane(chat, 8))
  console.log(
    JSON.stringify(
      {
        base,
        node: process.version,
        rounds,
        iterations,
        unit: 'microseconds per request averaged within each batch',
        text16: { before, after },
        callsInThreeFragmentsEach: { one, eight },
      },
      null,
      2,
    ),
  )
} finally {
  globalThis.fetch = original
  rmSync(dir, { recursive: true, force: true })
}
