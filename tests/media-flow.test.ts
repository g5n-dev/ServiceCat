import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import { createDownlink } from '../sdk/media-flow/index.ts'

test('下行 · 未确认窗口跨越数据块，重复和非法回执都不会超发', async () => {
  const { signal } = new AbortController()
  const chunks: Uint8Array[] = []
  const flow = createDownlink({
    windowBytes: 8192,
    signal,
    write: async (chunk) => {
      chunks.push(chunk)
    },
  })
  const source = Buffer.alloc(16384)
  await flow.send(source.subarray(0, 8192))
  const pending = flow.send(source.subarray(8192))
  await tick()
  assert.deepEqual(
    chunks.map((c) => c.length),
    [2048, 2048, 2048, 2048],
  )
  assert.equal(flow.stats().peakBytes, 8192)
  for (const invalid of [-1, 8193, 1.5, NaN, Infinity]) assert.equal(flow.consumed(invalid), false)
  await assert.rejects(flow.send(source), /Concurrent/)
  assert.equal(flow.consumed(300), true)
  assert.equal(flow.consumed(300), true)
  assert.equal(flow.consumed(100), true)
  await tick()
  assert.equal(flow.stats().sentBytes, 8492)
  assert.equal(flow.stats().consumedBytes, 300)
  assert.equal(chunks.at(-1)?.byteLength, 300)
  flow.consumed(8192)
  await pending
  assert.equal(flow.stats().peakBytes, 8192)
  let offset = source.byteOffset
  for (const c of chunks) {
    assert.equal(c.buffer, source.buffer)
    assert.equal(c.byteOffset, offset)
    assert.ok(c.length <= 2048)
    offset += c.length
  }
  assert.equal(offset, source.byteOffset + source.byteLength)
  assert.equal(flow.consumed(source.byteLength), true)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('下行 · 早于传输完成的 ACK、暂停、恢复不串包或并发写入', async () => {
  const { signal } = new AbortController()
  let offset = 0,
    active = 0
  const flow = createDownlink({
    windowBytes: 8,
    signal,
    write: async (c) => {
      assert.equal(++active, 1)
      offset += c.byteLength
      assert.equal(flow.consumed(offset), true)
      if (offset === 8) flow.hold(true)
      await tick()
      active--
    },
  })
  const pending = flow.send(Buffer.alloc(28))
  await tick()
  await tick()
  assert.equal(offset, 8)
  flow.hold(false)
  flow.hold(true)
  await delay(5)
  assert.ok(flow.stats().waitMs >= 1)
  assert.equal(offset, 8)
  flow.hold(false)
  await pending
  assert.equal(offset, 28)
  assert.equal(flow.stats().peakBytes, 8)
  assert.equal(flow.stats().consumedBytes, 28)
})

test('下行 · 接收端卡住时 4 MiB 只发 8 KiB，打断直接释放，无后续写入', async () => {
  const controller = new AbortController()
  let sent = 0
  const flow = createDownlink({
    windowBytes: 8192,
    signal: controller.signal,
    write: async (c) => {
      sent += c.byteLength
    },
  })
  const pending = flow.send(Buffer.alloc(4 * 1024 * 1024))
  await tick()
  assert.equal(sent, 8192)
  assert.equal(flow.stats().peakBytes, sent)
  controller.abort(new Error('barge'))
  await assert.rejects(pending, /barge/)
  flow.consumed(sent)
  await tick()
  assert.equal(sent, 8192)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('下行 · 传输卡住时模型截止信号立即生效，晚到的写回调不能恢复发送', async () => {
  const controller = new AbortController(),
    deadline = new AbortController()
  let finish!: () => void
  let count = 0
  const flow = createDownlink({
    windowBytes: 8192,
    signal: controller.signal,
    write: () => {
      count++
      return new Promise((resolve) => {
        finish = resolve
      })
    },
  })
  const pending = flow.send(Buffer.alloc(8192), deadline.signal)
  deadline.abort(new Error('cancelled'))
  await assert.rejects(pending, /cancelled/)
  finish()
  await tick()
  await assert.rejects(flow.send(Buffer.alloc(1)), /closed/)
  assert.equal(count, 1)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.equal(getEventListeners(deadline.signal, 'abort').length, 0)
})

test('下行 · 写入与等待额度分别有超时保护，清理计时器与监听', async () => {
  for (const stuck of [true, false]) {
    const { signal } = new AbortController()
    const flow = createDownlink({
      windowBytes: 1,
      signal,
      stallMs: 10,
      write: () => (stuck ? new Promise(() => {}) : Promise.resolve()),
    })
    await assert.rejects(flow.send(Buffer.alloc(2)), { name: 'TimeoutError' })
    assert.equal(flow.stats().sentBytes, 1)
    assert.equal(getEventListeners(signal, 'abort').length, 0)
    await assert.rejects(flow.send(Buffer.alloc(1)), /closed/)
  }
})

test('下行 · 无回执兼容模式保持 16 KiB 分片，发送成功不虚构消费量', async () => {
  const chunks: number[] = []
  const flow = createDownlink({
    windowBytes: 0,
    signal: new AbortController().signal,
    write: async (c) => {
      chunks.push(c.length)
    },
  })
  await flow.send(Buffer.alloc(0))
  await flow.send(Buffer.alloc(32769))
  assert.deepEqual(chunks, [16384, 16384, 1])
  assert.equal(flow.consumed(10), false)
  assert.deepEqual(flow.stats(), {
    sentBytes: 32769,
    consumedBytes: 0,
    peakBytes: 0,
    waitMs: 0,
    targetBytes: 0,
    adjustments: 0,
  })
})

test('下行 · 参数验证、预取消、写入失败均不残留监听或触发后续写入', async () => {
  const { signal } = new AbortController()
  let count = 0
  const options = {
    windowBytes: 8192,
    signal,
    write: async () => {
      count++
      throw new Error('disconnect')
    },
  }
  for (const invalid of [-1, 3.5, NaN, Infinity]) {
    assert.throws(() => createDownlink({ ...options, windowBytes: invalid }), RangeError)
    assert.throws(() => createDownlink({ ...options, stallMs: invalid }), RangeError)
  }
  const flow = createDownlink(options)
  await assert.rejects(flow.send(Buffer.alloc(1), AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(count, 0)
  await assert.rejects(flow.send(Buffer.alloc(2 ** 16)), /disconnect/)
  await assert.rejects(flow.send(Buffer.alloc(1)), /closed/)
  assert.equal(count, 1)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('自适应窗口 · 慢回执减半，平稳时保持，快速消费逐步恢复且不超过协商上限', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const flow = createDownlink({
    windowBytes: 8192,
    adaptive: true,
    signal: new AbortController().signal,
    write: async () => {},
  })
  async function cycle(delayMs: number, expected: number) {
    const before = flow.stats()
    await flow.send(Buffer.alloc(before.targetBytes))
    now += delayMs
    assert.equal(flow.consumed(before.sentBytes + before.targetBytes), true)
    const after = flow.stats()
    assert.equal(after.ackMs, delayMs)
    assert.equal(after.targetBytes, expected)
    assert.equal(after.peakBytes, 8192)
  }
  assert.equal(flow.stats().targetBytes, 8192)
  assert.equal(flow.stats().ackMs, undefined)
  await cycle(240, 4096)
  await cycle(600, 2048)
  await cycle(350, 2048)
  await cycle(120, 2048)
  await cycle(80, 3072)
  for (let n = 4096; n <= 8192; n += 1024) await cycle(25, n)
  await cycle(0, 8192)
  assert.equal(flow.stats().adjustments, 8)
})

test('自适应窗口 · 部分确认后缩窗只等存量排空，重复和滞后确认不会重新调节', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const controller = new AbortController()
  const flow = createDownlink({
    windowBytes: 8192,
    adaptive: true,
    signal: controller.signal,
    write: async () => {},
  })
  const pending = flow.send(Buffer.alloc(32768))
  await tick()
  now = 150
  flow.consumed(6144)
  await tick()
  assert.equal(flow.stats().sentBytes, 14336)
  now = 300
  flow.consumed(8192)
  await tick()
  assert.equal(flow.stats().targetBytes, 4096)
  assert.equal(flow.stats().sentBytes, 14336)
  assert.equal(flow.consumed(14337), false)
  flow.consumed(8192)
  flow.consumed(6144)
  flow.consumed(10240)
  await tick()
  assert.equal(flow.stats().adjustments, 1)
  assert.equal(flow.stats().sentBytes, 14336)
  flow.consumed(12288)
  await tick()
  assert.equal(flow.stats().sentBytes, 16384)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  const stopped = flow.stats()
  assert.equal(flow.consumed(16384), false)
  assert.deepEqual(flow.stats(), stopped)
})

test('自适应窗口 · 不把暂停、断续上游和小块传输误判为慢链路', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const flow = createDownlink({
    windowBytes: 8192,
    adaptive: true,
    signal: new AbortController().signal,
    write: async () => {},
  })
  await flow.send(Buffer.alloc(3))
  now += 700
  flow.consumed(3)
  assert.equal(flow.stats().ackMs, undefined)
  await flow.send(Buffer.alloc(8192))
  flow.hold(true)
  now += 600
  flow.consumed(8195)
  flow.hold(false)
  assert.equal(flow.stats().ackMs, undefined)
  assert.equal(flow.stats().targetBytes, 8192)
  const tiny = createDownlink({
    windowBytes: 97,
    adaptive: true,
    signal: new AbortController().signal,
    write: async () => {},
  })
  await tiny.send(Buffer.alloc(97))
  now += 600
  tiny.consumed(97)
  assert.equal(tiny.stats().targetBytes, 97)
  assert.equal(tiny.stats().adjustments, 0)
})
