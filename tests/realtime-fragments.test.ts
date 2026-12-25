import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDownlink } from '../sdk/media-flow/index.ts'
import { realtimeInput } from '../server/realtimeInput.ts'
import { highWater, realtimeStream } from '../server/realtimeStream.ts'

function setup() {
  const events: string[] = []
  const q = realtimeStream({
    pause: () => events.push('pause'),
    resume: () => events.push('resume'),
    cancel: () => events.push('cancel'),
  })
  return { q, events, controller: new AbortController() }
}

test('碎片下行 · 首片和孤立小片不等下一包，普通帧保持原始引用', async () => {
  const { q, controller } = setup()
  const input = [Buffer.alloc(16, 1), Buffer.alloc(24, 2), Buffer.alloc(960, 3), Buffer.alloc(960, 4)]
  const seen: Buffer[] = []
  q.push(input[0])
  const result = q.reader.pump(controller.signal, async (buf) => {
    seen.push(buf)
  })
  assert.equal(seen[0], input[0])
  for (const part of input.slice(1)) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    q.push(part)
    await Promise.resolve()
    assert.equal(seen.at(-1), part)
  }
  q.end({ status: 'completed', bytes: 1960, text: 'ok' })
  assert.equal(await result, 1960)
  assert.equal(seen.length, 4)
})

test('碎片下行 · 4,000 个已排队小片逐字节一致，最大单次发送和在途额度均为 2 KiB', async () => {
  const { q, controller } = setup()
  const input = Buffer.alloc(64_000)
  for (let i = 0; i < input.length; i++) input[i] = (i * 43 + (i >> 5)) % 251
  for (let i = 0; i < input.length; i += 16) q.push(input.subarray(i, i + 16))
  q.end({ status: 'completed', bytes: input.length, text: 'ok' })
  const output: Uint8Array[] = []
  let offset = 0
  const flow = createDownlink({
    windowBytes: 2048,
    signal: controller.signal,
    async write(frame) {
      assert.ok(frame.length <= 2048)
      output.push(frame)
      offset += frame.length
      if (offset % 2048 === 0) assert.ok(flow.consumed(offset))
    },
  })
  const total = await q.reader.pump(controller.signal, (part) => flow.send(part))
  assert.equal(total, input.length)
  assert.equal(output[0].length, 16)
  assert.equal(output.length, 33)
  assert.equal(flow.stats().peakBytes, 2048)
  assert.equal(q.reader.peakBytes(), input.length)
  assert.deepEqual(Buffer.concat(output), input)
})

test('碎片下行 · 大小片混合保序，越过低水位后允许同步恢复并追加', async () => {
  const events: string[] = []
  const extra = Buffer.alloc(52, 39)
  const q = realtimeStream({
    pause: () => events.push('pause'),
    resume() {
      events.push('resume')
      q.push(extra)
      q.end({ status: 'completed', bytes: highWater + extra.length, text: 'ok' })
    },
    cancel: () => events.push('cancel'),
  })
  const expected = Buffer.alloc(highWater)
  for (let i = 0; i < expected.length; i++) expected[i] = (i * 59 + (i >> 6)) % 253
  const sizes = [1, 8, 127, 240, 36, 512, 960, 13, 178, 95, 2, 4, 16, 18, 2048, 7]
  let next = 0
  for (let i = 0; i < expected.length;) {
    const n = sizes[next++ % sizes.length]
    q.push(expected.subarray(i, i + n))
    i += n
  }
  assert.deepEqual(events, ['pause'])
  const output: Buffer[] = []
  const total = await q.reader.pump(new AbortController().signal, async (frame) => {
    assert.ok(frame.length <= 2048)
    output.push(frame)
  })
  assert.equal(total, expected.length + extra.length)
  assert.deepEqual(Buffer.concat(output), Buffer.concat([expected, extra]))
  assert.deepEqual(events, ['pause', 'resume'])
})

test('碎片下行 · 额度耗尽立刻打断，不依赖下一次 ACK，不回放积压', async () => {
  const { q, controller, events } = setup()
  for (let i = 0; i < 2048; i++) q.push(Buffer.alloc(32, i))
  const output: number[] = []
  const flow = createDownlink({
    windowBytes: 2048,
    signal: controller.signal,
    async write(frame) {
      output.push(frame.length)
    },
  })
  const result = q.reader.pump(controller.signal, (part) => flow.send(part))
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(output, [32, 2016])
  controller.abort()
  assert.equal(flow.consumed(2048), false)
  q.push(Buffer.alloc(16))
  await assert.rejects(result, { name: 'AbortError' })
  assert.deepEqual(await q.reader.result, { status: 'cancelled' })
  assert.deepEqual(events, ['pause', 'cancel'])
  assert.deepEqual(output, [32, 2016])
})

test('碎片下行 · 零字节不消耗槽位，硬上限按未下发字节计，失败丢弃积压', async () => {
  const { q, controller, events } = setup()
  q.push(Buffer.alloc(0))
  q.push(Buffer.alloc(highWater))
  q.push(Buffer.alloc(highWater))
  assert.throws(() => q.push(Buffer.alloc(1)), /backlog/)
  assert.equal(q.reader.peakBytes(), 2 * highWater)
  q.end({ status: 'failed' })
  await assert.rejects(
    q.reader.pump(controller.signal, async () => assert.fail()),
    /stopped/,
  )
  assert.deepEqual(events, ['pause'])
})

test('握手队列 · 不持有过大的网络缓冲区，握手后仍直接发送原引用', () => {
  const input = realtimeInput()
  const backing = Buffer.allocUnsafeSlow(65536)
  const part = backing.subarray(123, 123 + 640)
  part.fill(17)
  input.push(part)
  const frames: Buffer[] = []
  input.attach({ push: (buf) => frames.push(buf), finish: () => assert.fail() })
  assert.deepEqual(frames[0], part)
  assert.notEqual(frames[0].buffer, part.buffer)
  assert.equal(frames[0].buffer.byteLength, 640)
  input.push(part)
  assert.equal(frames[1], part)
  input.close()
})

test('握手队列 · 刷出前缀期间断开，不继续写入或提交结束', () => {
  const input = realtimeInput()
  const frame = Buffer.alloc(640)
  for (let i = 0; i < 1100; i++) input.push(frame)
  assert.throws(() => input.push(frame), /Invalid/)
  input.finish()
  let count = 0
  input.attach({
    push() {
      count++
      input.close()
    },
    finish: () => assert.fail(),
  })
  assert.equal(count, 1)
})

test('碎片下行 · 恢复上游读取时同步终止，尚未写出的帧也要丢弃', async () => {
  for (const cause of ['abort', 'failure']) {
    const controller = new AbortController()
    const q = realtimeStream({
      pause() {},
      resume() {
        if (cause === 'abort') controller.abort()
        else q.end({ status: 'failed' })
      },
      cancel() {},
    })
    q.push(Buffer.alloc(highWater))
    const result = q.reader.pump(controller.signal, async () => assert.fail('stale audio'))
    await assert.rejects(result, cause === 'abort' ? { name: 'AbortError' } : /stopped/)
  }
})
