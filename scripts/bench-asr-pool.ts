// node --import tsx scripts/bench-asr-pool.ts [binary A] [binary B] ...
// node --import tsx scripts/bench-asr-pool.ts --compare-workers
// Compare isolated release binaries against identical local audio. Each CLI
// argument names a trusted servicecat-voice binary. Use A B B A to offset drift.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { latency } from './bench-stats.ts'

const binaries = process.argv.slice(2)
const local = 'voice/target/release/servicecat-voice'
const compareWorkers = binaries[0] === '--compare-workers'
if (compareWorkers && binaries.length !== 1) throw Error('Use --compare-workers with the local release build')
if (!binaries.length) binaries.push(local)
const phrases = ['你好，请帮我查询一下昨天的订单。', '如果没发货就帮我取消。', '不是这个订单，请转人工。']
const normalize = (text: string) => text.replace(/[\p{P}\s]/gu, '')
const directory = mkdtempSync(join(tmpdir(), 'sc-asr-bench-'))
const model = resolve('.data/models/ggml-base.bin')
// Every run gets the same waveform mix at each concurrency. Skip the warmup.
const rounds = 12
async function measure(binary: string, clips: Blob[], workers?: number) {
  const child = spawn(resolve(binary), [model, '0'], {
    cwd: directory,
    env: workers ? { ...process.env, SERVICECAT_ASR_WORKERS: String(workers) } : process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stderr.on('data', (data) => {
    log = (log + data).slice(-8000)
  })
  const done = once(child, 'close')
  try {
    const lines = createInterface({ input: child.stdout })
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(30000) }),
      done.then(() => {
        throw Error('Voice service failed to start\n' + log)
      }),
    ])
    const origin = /^ServiceCat Voice · (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1]
    assert.ok(origin, 'Unexpected voice service readiness line')
    // Point-in-time resident size only. This does not measure GPU allocations.
    const rssMiB = () =>
      +(
        Number(execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' })) / 1024
      ).toFixed(1)
    async function send(i: number) {
      const form = new FormData()
      form.append('model', 'whisper-base')
      form.append('file', clips[i], 'input.wav')
      const start = performance.now()
      const res = await fetch(origin + '/v1/audio/transcriptions', {
        method: 'POST',
        body: form,
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      })
      assert.equal(res.status, 200)
      const result = await res.json()
      const elapsed = performance.now() - start
      assert.equal(normalize(result.text), normalize(phrases[i]))
      return elapsed
    }
    if (workers === 2 && log.includes('额外解码器不可用')) throw Error('Two decoders did not fit in memory')
    const initialRssMiB = rssMiB()
    await Promise.all([send(0), send(1), send(2), send(0)])
    const results = []
    for (const concurrency of [1, 2, 4]) {
      const perRequest: number[] = []
      const perBatch: number[] = []
      for (let round = 0; round < rounds; round++) {
        const start = performance.now()
        perRequest.push(
          ...(await Promise.all(
            Array.from({ length: concurrency }, (_, j) => send((round + j) % phrases.length)),
          )),
        )
        perBatch.push(performance.now() - start)
      }
      results.push({ concurrency, request: latency(perRequest), batch: latency(perBatch), rssMiB: rssMiB() })
    }
    console.log(
      JSON.stringify({
        binary: basename(binary),
        requestedWorkers: workers,
        cpu: cpus()[0].model,
        source: 'Tingting zh-CN PCM16 16 kHz',
        rounds,
        warmup: 4,
        initialRssMiB,
        results,
      }),
    )
  } finally {
    child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 4000)
    try {
      await done
    } finally {
      clearTimeout(force)
    }
  }
}
try {
  const clips = phrases.map((input, i) => {
    const file = join(directory, i + '.wav')
    execFileSync(
      '/usr/bin/say',
      ['-v', 'Tingting', '--file-format=WAVE', '--data-format=LEI16@16000', '-o', file],
      { input },
    )
    return new Blob([new Uint8Array(readFileSync(file))], { type: 'audio/wav' })
  })
  if (compareWorkers) {
    for (const workers of [1, 2, 2, 1]) await measure(local, clips, workers)
  } else {
    for (const binary of binaries) await measure(binary, clips)
  }
} finally {
  rmSync(directory, { recursive: true, force: true })
}
