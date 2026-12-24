import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { MINIMAX_TTS_MODELS, MINIMAX_VOICE } from '../models.ts'
import { streamSpeech, type Connection } from '../server/model-transport.ts'

async function provide(
  t: TestContext,
  provider: 'openai' | 'minimax',
  respond: (res: ServerResponse) => void,
): Promise<Connection> {
  const server = createServer((req, res) => {
    req.resume()
    res.setHeader('content-type', provider === 'minimax' ? 'text/event-stream' : 'audio/mpeg')
    respond(res)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return {
    key: 'local-test',
    config: {
      provider,
      kind: 'tts',
      model: provider === 'minimax' ? MINIMAX_TTS_MODELS[0] : 'tts',
      voice: MINIMAX_VOICE,
      id: 'local',
      name: 'local',
      active: true,
      hasKey: true,
      stream: true,
      maxTokens: 100,
      timeoutMs: 400,
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
    },
  }
}

for (const provider of ['openai', 'minimax'] as const) {
  test(provider + ' · 终端等待播放窗口可以长于上游预算', { timeout: 5000 }, async (t) => {
    const connection = await provide(t, provider, (res) => {
      if (provider === 'openai') return res.end(Buffer.alloc(2))
      const envelope = (status: number) =>
        'data: ' + JSON.stringify({ data: { status, audio: '0000' }, base_resp: { status_code: 0 } }) + '\n\n'
      res.end(envelope(1) + envelope(2))
    })
    const sink = async (_: Uint8Array, _mime: string, signal: AbortSignal) => {
      await delay(550)
      signal.throwIfAborted()
    }
    const abort = AbortSignal.timeout(4000)
    const result = await streamSpeech(connection, 'test', abort, sink, undefined, true)
    assert.deepEqual(result, { bytes: 2, mime: 'audio/mpeg' })
    // No window negotiation: preserve the existing whole-request timeout.
    await assert.rejects(streamSpeech(connection, 'test', abort, sink), { status: 504 })
  })
}

test('等待播放结束后，上游不再出帧仍会超时', { timeout: 5000 }, async (t) => {
  const connection = await provide(t, 'openai', (res) => res.write(Buffer.alloc(1)))
  let written = false
  await assert.rejects(
    streamSpeech(
      connection,
      'test',
      AbortSignal.timeout(4000),
      async (_, _mime, signal) => {
        await delay(550)
        signal.throwIfAborted()
        written = true
      },
      undefined,
      true,
    ),
    { status: 504 },
  )
  assert.equal(written, true)
})

test('多段上游耗时累计，写入不能刷新服务商预算', { timeout: 5000 }, async (t) => {
  const connection = await provide(t, 'openai', (res) => {
    const timer = setInterval(() => res.write(Buffer.alloc(1)), 120)
    res.once('close', () => clearInterval(timer))
    res.write(Buffer.alloc(1))
  })
  let count = 0
  await assert.rejects(
    streamSpeech(
      connection,
      'test',
      AbortSignal.timeout(3500),
      () => {
        count++
      },
      undefined,
      true,
    ),
    { status: 504 },
  )
  assert.ok(count > 0)
})

test('播放窗口等待中的外部打断会立刻取消读取和阻塞的写入', { timeout: 5000 }, async (t) => {
  const connection = await provide(t, 'openai', (res) => res.write(Buffer.alloc(1)))
  const source = new AbortController()
  const reason = new Error('cancelled at terminal')
  let writing: AbortSignal | undefined
  await assert.rejects(
    streamSpeech(
      connection,
      'test',
      source.signal,
      (_, _mime, signal) => {
        writing = signal
        queueMicrotask(() => source.abort(reason))
        return new Promise<void>(() => {})
      },
      undefined,
      true,
    ),
    reason,
  )
  assert.equal(writing?.reason, reason)
})
