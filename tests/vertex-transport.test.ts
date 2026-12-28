import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingHttpHeaders, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import {
  chat,
  discover,
  ModelError,
  vertexModelId,
  type Connection,
} from '../server/model-transport.ts'
import type { ModelConfig } from '../models.ts'

const image = 'data:image/png;base64,aGVsbG8='

function vertexConfig(over: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id: 'vertex',
    name: 'Vertex Gemini',
    provider: 'vertex',
    model: 'vertex_ai/gemini-3-flash-preview',
    kind: 'chat',
    baseUrl: '',
    active: true,
    hasKey: true,
    timeoutMs: 5000,
    maxTokens: 512,
    stream: false,
    vision: true,
    temperature: 0.7,
    ...over,
  }
}

function makeInput(images: string[] = [image]) {
  return {
    signal: new AbortController().signal,
    messages: [
      { role: 'system' as const, content: '接待客户' },
      { role: 'user' as const, content: '你好' },
      { role: 'assistant' as const, content: '历史答复' },
      { role: 'user' as const, content: '再问' },
    ],
    images,
    onToken(_t: string) {},
  }
}

async function loopback(t: TestContext, handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const root = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return root
}

function readBody(req: import('node:http').IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let text = ''
    req.on('data', (c) => (text += c))
    req.on('end', () => resolve(text ? JSON.parse(text) : {}))
    req.on('error', reject)
  })
}

test('vertexModelId 去除 vertex_ai/ 前缀，裸模型 ID 保持不变', () => {
  assert.equal(vertexModelId('vertex_ai/gemini-3-flash-preview'), 'gemini-3-flash-preview')
  assert.equal(vertexModelId('gemini-3-pro-preview'), 'gemini-3-pro-preview')
})

test('Vertex 原生非流式 · generateContent 路径、body、鉴权、文本与 usageMetadata', async (t) => {
  let url = ''
  let headers: IncomingHttpHeaders = {}
  let body: any
  const root = await loopback(t, async (req, res) => {
    url = req.url!
    headers = req.headers
    body = await readBody(req)
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: '欢迎' }] }, finishReason: 'FINISH_REASON_STOP' }],
        usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 2, totalTokenCount: 13 },
      }),
    )
  })
  const connection: Connection = { config: vertexConfig({ baseUrl: root }), key: 'fixture-token' }
  const result = await chat(connection, makeInput())

  assert.equal(url, '/publishers/google/models/gemini-3-flash-preview:generateContent')
  assert.equal(headers.authorization, 'Bearer fixture-token')
  assert.equal(body.systemInstruction.parts[0].text, '接待客户')
  assert.deepEqual(body.contents[0], { role: 'user', parts: [{ text: '你好' }] })
  assert.equal(body.contents[1].role, 'model')
  assert.deepEqual(body.contents[1].parts, [{ text: '历史答复' }])
  assert.deepEqual(body.contents[2].parts[1], { inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' } })
  assert.equal(body.generationConfig.temperature, 0.7)
  assert.equal(body.generationConfig.maxOutputTokens, 512)

  assert.equal(result.text, '欢迎')
  assert.equal(result.inputTokens, 11)
  assert.equal(result.outputTokens, 2)
})

test('Vertex 原生流式 · streamGenerateContent?alt=sse，SSE 分片重组并读取末帧用量', async (t) => {
  let url = ''
  const tokens: string[] = []
  const root = await loopback(t, (req, res) => {
    url = req.url!
    res.setHeader('Content-Type', 'text/event-stream')
    const first = 'data: {"candidates":[{"content":{"parts":[{"text":"你好"}]},"finishReason":"FINISH_REASON_STOP"}]}\n\n'
    const last = 'data: {"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":3,"totalTokenCount":12}}\n\n'
    // Split the first SSE frame across two writes to exercise reassembly.
    res.write(first.slice(0, 14))
    setImmediate(() => {
      res.write(first.slice(14))
      res.write(last)
      res.end()
    })
  })
  const connection: Connection = {
    config: vertexConfig({ baseUrl: root, stream: true }),
    key: 'fixture-token',
  }
  const result = await chat(connection, { ...makeInput(), onToken: (x) => tokens.push(x) })

  assert.equal(url, '/publishers/google/models/gemini-3-flash-preview:streamGenerateContent?alt=sse')
  assert.equal(result.text, '你好')
  assert.equal(result.inputTokens, 9)
  assert.equal(result.outputTokens, 3)
  assert.deepEqual(tokens, ['你好'])
})

test('vision=false 时图片被剥离，不进入 inlineData', async (t) => {
  let body: any
  const root = await loopback(t, async (req, res) => {
    body = await readBody(req)
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: '收到' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
      }),
    )
  })
  const connection: Connection = {
    config: vertexConfig({ baseUrl: root, vision: false }),
    key: 'fixture-token',
  }
  const result = await chat(connection, makeInput())
  for (const turn of body.contents) {
    assert.equal(turn.parts.some((p: any) => p.inlineData), false)
  }
  assert.equal(result.text, '收到')
})

test('MAX_TOKENS 新旧枚举均归一化为长度错误', async (t) => {
  for (const reason of ['MAX_TOKENS', 'FINISH_REASON_MAX_TOKENS']) {
    const root = await loopback(t, (_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '半截' }] }, finishReason: reason }],
        }),
      )
    })
    const connection: Connection = { config: vertexConfig({ baseUrl: root }), key: 'fixture-token' }
    await assert.rejects(chat(connection, makeInput([])), (error: ModelError) => {
      assert.ok(error instanceof ModelError)
      assert.match(error.message, /回复超出长度限制/)
      return true
    })
  }
})

test('非空但异常终止的候选不得计为有效回答', async (t) => {
  for (const reason of ['SAFETY', 'FINISH_REASON_SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'OTHER']) {
    const root = await loopback(t, (_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: '不完整回复' }] }, finishReason: reason }] }))
    })
    const connection: Connection = { config: vertexConfig({ baseUrl: root }), key: 'k' }
    await assert.rejects(chat(connection, makeInput([])), (error: ModelError) => {
      assert.ok(error instanceof ModelError)
      assert.match(error.message, /未正常完成/)
      return true
    })
  }
})

test('上游非 2xx 与空候选分别归一化到既有 ModelError 语义', async (t) => {
  const root = await loopback(t, (_req, res) => {
    res.statusCode = 401
    res.end()
  })
  const connection: Connection = { config: vertexConfig({ baseUrl: root }), key: 'bad' }
  await assert.rejects(chat(connection, makeInput([])), (error: ModelError) => {
    assert.equal(error.status, 502)
    assert.match(error.message, /401/)
    return true
  })

  const empty = await loopback(t, (_req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({}))
  })
  const emptyConnection: Connection = { config: vertexConfig({ baseUrl: empty }), key: 'k' }
  await assert.rejects(chat(emptyConnection, makeInput([])), (error: ModelError) => {
    assert.ok(error instanceof ModelError)
    assert.match(error.message, /模型未返回文本/)
    return true
  })
})

test('Vertex 不支持模型列表发现', async (t) => {
  const root = await loopback(t, (_req, res) => res.end())
  const connection: Connection = { config: vertexConfig({ baseUrl: root }), key: 'k' }
  await assert.rejects(async () => discover(connection, new AbortController().signal), /固定模型 ID/)
})
