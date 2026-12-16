import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { measureTokens, meterGeneration } from '../server/tokenMeter.ts'
import { tokenUsage } from '../models.ts'

test('离线 BPE 对中英文、特殊字面量和重复内容可重复计数，完整上报时不参与拼接', async () => {
  assert.deepEqual(await measureTokens(['你好', 'Hello world'], '<|endoftext|>'), {
    input: 3,
    output: 7,
    total: 10,
    estimated: ['input', 'output', 'total'],
  })
  assert.deepEqual(await measureTokens(['你好'], 'Hello world', tokenUsage(0, 0, 0)), {
    input: 0,
    output: 0,
    total: 0,
  })
  assert.deepEqual(await measureTokens(['你好'], 'Hello world', tokenUsage(7, 13, 25)), {
    input: 7,
    output: 13,
    total: 25,
  })
  assert.deepEqual(await measureTokens(['你好'], 'Hello world', tokenUsage(null, null, 30)), {
    input: 10,
    output: 20,
    total: 30,
    estimated: ['input', 'output'],
  })
  assert.deepEqual(await measureTokens(['你好'], 'Hello world', tokenUsage(null, null, 0)), {
    input: 0,
    output: 0,
    total: 0,
    estimated: ['input', 'output'],
  })
  assert.deepEqual(await measureTokens(['你好'], 'Hello world', tokenUsage(7, null, 30)), {
    input: 7,
    output: 23,
    total: 30,
    estimated: ['output'],
  })
  assert.deepEqual(await measureTokens(['你好'], 'Hello world', tokenUsage(7, null, 3)), {
    input: 7,
    output: 2,
    total: 9,
    estimated: ['output', 'total'],
  })
  assert.deepEqual(await measureTokens(['你好'], 'Hello world', tokenUsage(null, 0)), {
    input: 1,
    output: 0,
    total: 1,
    estimated: ['input', 'total'],
  })
})

test('并行分词不串请求，超长与满队列保留本地估算，代理对和空回复可计数', async () => {
  const text = 'a'.repeat(2047) + '😃' + '中文'
  const split = await measureTokens([text], text)
  assert.equal(split.input, split.output)
  assert.ok(split.input! > 0)
  const row = await measureTokens(['大'.repeat(1000001)], '')
  assert.equal(row.input, 1000001)
  assert.equal(row.output, 0)
  assert.equal(row.total, row.input)
  assert.deepEqual(row.estimated, ['input', 'output', 'total'])
  const calls = await Promise.all(
    Array.from({ length: 36 }, (_, i) => measureTokens(['我'.repeat(i)], '你'.repeat(i + 1))),
  )
  for (const [i, c] of calls.entries()) {
    assert.equal(c.input, i)
    assert.equal(c.output, i + 1)
    assert.equal(c.total, i + i + 1)
  }
})

test('输入包含系统提示、上下文与格式约束，忽略图片二进制和连接凭据，取消不产生计量结果', async () => {
  const args = {
    modelId: 'private',
    signal: new AbortController().signal,
    messages: [{ role: 'user' as const, content: '你好' }],
    onToken() {},
  }
  const incomplete = { text: 'Hello world', inputTokens: 0, outputTokens: 0, usage: tokenUsage(null, null) }
  const a = await meterGeneration(args, incomplete)
  assert.equal(a.outputTokens, 2)
  assert.deepEqual(
    await meterGeneration({ ...args, images: ['data:image/png;base64,' + 'x'.repeat(15000)] }, incomplete),
    a,
  )
  const b = await meterGeneration(
    {
      ...args,
      messages: [{ role: 'system', content: '内部系统提示' }, ...args.messages],
      ollamaSchema: { type: 'array' },
    },
    incomplete,
  )
  assert.ok(a.inputTokens < b.inputTokens)
  assert.ok(!JSON.stringify(b).includes('内部系统提示'))
  await assert.rejects(meterGeneration({ ...args, signal: AbortSignal.abort() }, incomplete), {
    name: 'AbortError',
  })
})

test('计数线程拒收、退出或积压时有界退回字节估算，后续请求重新使用分词器', async (t) => {
  const sample = () => measureTokens(['Hello world'], '你好')
  const fallback = { input: 4, output: 2, total: 6, estimated: ['input', 'output', 'total'] }
  const normal = { ...fallback, input: 2, output: 1, total: 3 }
  assert.deepEqual(await sample(), normal)
  const post = t.mock.method(Worker.prototype, 'postMessage', () => {
    throw Error('暂时无法发送')
  })
  assert.deepEqual(await sample(), fallback)
  post.mock.mockImplementation(function (this: Worker) {
    void this.terminate()
  })
  assert.deepEqual(await sample(), fallback)
  post.mock.restore()
  assert.deepEqual(await sample(), normal)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stalled = t.mock.method(Worker.prototype, 'postMessage', () => {})
  const batch = [sample(), sample()]
  t.mock.timers.tick(2001)
  assert.deepEqual(await Promise.all(batch), [fallback, fallback])
  stalled.mock.restore()
  t.mock.timers.reset()
  assert.deepEqual(await sample(), normal)
})
