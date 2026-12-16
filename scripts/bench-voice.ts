// Compare builds using the same deterministic synthesized source phrases.
// Timing uses only the provider's multipart handler (including decode + inference).
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const url =
  'http://127.0.0.1:' + Number(process.env.SERVICECAT_VOICE_PORT || 4321) + '/v1/audio/transcriptions'
const phrases = ['你好，请帮我查询一下昨天的订单。', '如果没发货就帮我取消。', '不是这个订单，请转人工。']
const normalize = (text: string) => text.replace(/[\p{P}\s]/gu, '')
const directory = mkdtempSync(join(tmpdir(), 'servicecat-whisper-'))
try {
  const clips = phrases.map((text, index) => {
    const path = join(directory, index + '.wav')
    execFileSync(
      '/usr/bin/say',
      ['-v', 'Tingting', '--file-format=WAVE', '--data-format=LEI16@16000', '-o', path],
      { input: text },
    )
    return new Blob([new Uint8Array(readFileSync(path))], { type: 'audio/wav' })
  })
  async function transcribe(index: number) {
    const form = new FormData()
    form.append('model', 'whisper-base')
    form.append('file', clips[index], 'sample.wav')
    const response = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) })
    assert.ok(response.ok, '语音服务异常 · ' + response.status)
    const result = await response.json()
    assert.equal(normalize(result.text), normalize(phrases[index]))
    assert.ok(Number.isFinite(result.durationMs))
    return result.durationMs as number
  }
  const warmup = await transcribe(0)
  const times: number[] = []
  for (let i = 0; i < 15; i++) times.push(await transcribe(i % clips.length))
  const sorted = times.toSorted((a, b) => a - b)
  console.log(
    JSON.stringify(
      {
        cpu: cpus()[0].model,
        model: 'whisper-base',
        source: 'Tingting · 16 kHz mono PCM16',
        url,
        concurrency: 1,
        phrases,
        verified: times.length,
        warmupMs: warmup,
        minMs: sorted[0],
        medianMs: sorted[7],
        maxMs: sorted.at(-1),
        samplesMs: times,
      },
      null,
      2,
    ),
  )
} finally {
  rmSync(directory, { recursive: true, force: true })
}
