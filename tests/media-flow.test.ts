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
  assert.deepEqual(flow.stats(), { sentBytes: 32769, consumedBytes: 0, peakBytes: 0, waitMs: 0 })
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
