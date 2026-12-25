import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultInterruption } from '../speech.ts'
import { simCapture } from '../server/simCapture.ts'

const config = { ...defaultInterruption, adaptive: false, attackMs: 40, endMs: 60 }
const quiet = Buffer.alloc(640)
const loud = Buffer.alloc(640, 17)

test('SIM 上行 · 回送起声前帧，持续转发到最后一帧，与原 WAV 路径一致，下一句独立', () => {
  const buffered = simCapture(config)
  const capture = simCapture(config)
  const sent: Buffer[] = []
  const write = (frame: Buffer) => sent.push(frame)
  let now = performance.now()
  const push = (frame: Buffer) => {
    now += 20
    return [buffered.accept(frame, now), capture.accept(frame, now)] as const
  }
  assert.throws(() => capture.forward(write))
  for (let i = 0; i < 20; i++) {
    const pre = Buffer.alloc(640)
    pre.writeInt16LE(i)
    push(pre)
  }
  push(loud)
  assert.deepEqual(push(loud), ['start', 'start'])
  capture.forward(write)
  assert.equal(sent.length, 13)
  assert.throws(() => capture.forward(write))
  const next = Buffer.alloc(640, 24)
  push(next)
  assert.equal(sent.at(-1), next)
  push(quiet)
  push(quiet)
  const [wav, done] = push(quiet)
  assert.equal(done, 'streamed')
  assert.ok(Buffer.isBuffer(wav))
  assert.deepEqual(Buffer.concat(sent), wav.subarray(44))
  assert.throws(() => capture.forward(write))
  push(loud)
  push(loud)
  push(quiet)
  push(quiet)
  const [reference, fresh] = push(quiet)
  assert.ok(Buffer.isBuffer(fresh))
  assert.deepEqual(fresh, reference)
  assert.equal(sent.length, 17)
})

test('SIM 上行 · 断流和重新配置丢弃旧 writer，等静音恢复再开启新段', () => {
  for (const gap of [true, false]) {
    const capture = simCapture(config)
    let now = performance.now()
    const push = (frame: Buffer) => capture.accept(frame, (now += 20))
    push(loud)
    assert.equal(push(loud), 'start')
    let count = 0
    capture.forward(() => count++)
    capture.reset(config, gap)
    assert.throws(() => capture.forward(() => {}))
    push(loud)
    assert.equal(push(loud), undefined)
    push(quiet)
    push(quiet)
    push(quiet)
    push(loud)
    assert.equal(push(loud), 'start')
    const fresh: Buffer[] = []
    capture.forward((frame) => fresh.push(frame))
    assert.deepEqual(fresh, [loud, loud])
    assert.equal(count, 2)
  }
})

test('SIM 上行 · 转发后清空缓存仍计入 1100 帧硬上限', () => {
  // Force a late onset to reach the safety cap before the normal 20 s VAD cutoff.
  const capture = simCapture({ ...config, attackMs: 21780 })
  let now = performance.now()
  const push = (frame: Buffer) => capture.accept(frame, (now += 20))
  for (let i = 0; i < 11; i++) push(quiet)
  for (let i = 0; i < 1088; i++) push(loud)
  assert.equal(push(loud), 'start')
  let count = 0
  capture.forward(() => count++)
  assert.equal(count, 1100)
  assert.throws(() => push(loud), /Bad capture frame/)
  assert.equal(count, 1100)
})
