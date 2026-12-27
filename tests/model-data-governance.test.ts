import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import express from 'express'
import { test, type TestContext } from 'node:test'
import { createGateway } from '../server/gateway.ts'
import type { Generate, ModelConfig } from '../models.ts'
import type { State } from '../shared.ts'

const IMAGE = 'data:image/png;base64,aGVsbG8tY29udGVudA=='

async function serve(t: TestContext, app: express.Express) {
  const server = app.listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}

function model(id: string, baseUrl: string, vision: boolean | undefined, active: boolean): ModelConfig {
  return {
    id,
    name: id,
    provider: 'openai',
    model: 'model-' + id,
    kind: 'chat',
    baseUrl,
    active,
    hasKey: false,
    timeoutMs: 45000,
    maxTokens: 1024,
    stream: true,
    ...(vision === undefined ? {} : { vision }),
  }
}

async function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sc-vision-governance-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const deps = { state: { models: [], agents: [] } as unknown as State, save() {}, dataDir }
  const gateway = createGateway(deps)
  const vendor = express().use(express.json())
  const baseUrl = await serve(t, vendor)
  const bodies: unknown[] = []
  vendor.post('/chat/completions', (req, res) => {
    bodies.push(req.body)
    res.json({
      choices: [{ message: { content: '收到' } }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    })
  })
  deps.state.models.push(
    model('text', baseUrl, false, true),
    model('legacy', baseUrl, undefined, false),
    model('vision', baseUrl, true, false),
  )
  const turn: Parameters<Generate>[0] = {
    modelId: '',
    signal: new AbortController().signal,
    messages: [
      { role: 'system', content: '接待客户' },
      { role: 'user', content: '看这张图' },
    ],
    onToken() {},
    images: [IMAGE],
  }
  return { deps, gateway, bodies, turn }
}

function bodyParts(body: unknown): unknown[] {
  const messages = (body as { messages: { content: unknown }[] }).messages
  return messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
}

test('文本模型（含未声明 vision 的旧配置）请求体不含图片 data URL', async (t) => {
  const { gateway, bodies, turn } = await fixture(t)
  await gateway.generate({ ...turn, modelId: 'text' })
  await gateway.generate({ ...turn, modelId: 'legacy' })
  assert.equal(bodies.length, 2)
  for (const body of bodies) {
    const serialized = JSON.stringify(body)
    assert.equal(serialized.includes('image_url'), false)
    assert.equal(serialized.includes('aGVsbG8tY29udGVudA=='), false)
    for (const part of bodyParts(body)) assert.equal(typeof (part as { content?: unknown }).content, 'string')
  }
})

test('视觉模型保留现有图文附件链路，图片 data URL 进入最后一条 user 消息', async (t) => {
  const { gateway, bodies, turn } = await fixture(t)
  await gateway.generate({ ...turn, modelId: 'vision' })
  assert.equal(bodies.length, 1)
  const body = bodies[0] as { messages: { role: string; content: unknown }[] }
  const lastUser = body.messages.find((m) => m.role === 'user')
  assert.ok(lastUser)
  const parts = lastUser.content as { type: string; text?: string; image_url?: { url: string } }[]
  assert.ok(Array.isArray(parts))
  const imagePart = parts.find((p) => p.type === 'image_url')
  assert.ok(imagePart)
  assert.equal(imagePart.image_url?.url, IMAGE)
  assert.ok(parts.some((p) => p.type === 'text' && p.text === '看这张图'))
})

test('未声明 vision 的模型配置在状态中不伪造能力标记', async (t) => {
  const { deps } = await fixture(t)
  const legacy = deps.state.models.find((m) => m.id === 'legacy')
  assert.ok(legacy)
  assert.equal('vision' in legacy, false)
  assert.notEqual(legacy.vision, true)
})
