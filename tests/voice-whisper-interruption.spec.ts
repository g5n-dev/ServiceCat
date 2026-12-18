import { once } from 'node:events'
import express from 'express'
import { expect, test } from '@playwright/test'
import type { State } from '../shared'
import { buildTurns, turnStatus } from '../turns'
import { newWorkspace } from './commitFixture'

test('流式回复中说话，Rust 分段和 Whisper 识别后原轮仍保留，插话只查单一次', async ({ page }) => {
  test.skip(process.env.SERVICECAT_TEST_VOICE !== '1', '需要本机 Rust、Whisper 和系统音色')
  test.setTimeout(90000)
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const post = async (route: string, data: object) => {
    const response = await page.request.post(api + route, { data })
    expect(response.ok()).toBeTruthy()
    return response
  }
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const baseUrl = 'http://127.0.0.1:' + (process.env.SERVICECAT_VOICE_PORT || 4321) + '/v1'
  for (const [kind, model] of [
    ['asr', 'whisper-base'],
    ['tts', 'macos-say'],
  ]) {
    await post('/models', {
      kind,
      model,
      name: model,
      baseUrl,
      provider: 'openai',
      active: true,
      voice: 'Tingting',
    })
  }
  const audio = await post('/models/speech', { text: '你好，请你帮我查询一下昨天的订单，看看有没有发货。' })
  // Hold a local model stream open while the audio travels through
  // AudioWorklet, the voice WebSocket, Rust VAD and local Whisper.
  const fragment = '请先打开灯泡的'
  const server = express()
    .post('/v1/chat/completions', (_req, res) => {
      res.type('text/event-stream')
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: fragment } }] }) + '\n\n')
    })
    .listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('未启动本地模型服务')
    await post('/models', {
      kind: 'chat',
      model: 'fixture',
      name: '打断测试',
      provider: 'openai',
      active: true,
      stream: true,
      timeoutMs: 45000,
      baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
    })
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const ctx = new AudioContext()
        await ctx.resume()
        const mic = ctx.createMediaStreamDestination()
        window.addEventListener(
          'play-sample',
          async (e) => {
            const sample = ctx.createBufferSource()
            const data = Uint8Array.from(atob((e as CustomEvent<string>).detail), (c) => c.charCodeAt(0))
            sample.buffer = await ctx.decodeAudioData(data.buffer)
            sample.connect(mic)
            sample.start()
          },
          { once: true },
        )
        return mic.stream
      }
    })
    await page.goto(prefix + '/studio#voice')
    await page.getByRole('button', { name: '关闭自动朗读' }).click()
    await page.getByRole('button', { name: '开始对话' }).click()
    await expect(page.getByRole('button', { name: '关闭麦克风' })).toBeVisible()
    const input = page.getByPlaceholder('也可以输入文字与智能体对话')
    await input.fill('如何激活灯泡')
    await input.press('Enter')
    const replies = page.locator('.caption.assistant')
    await expect(replies.first()).toContainText(fragment)
    const [initial] = buildTurns(await state())
    expect(initial.responses[0].streaming).toBe(true)
    await page.evaluate(
      (detail) => window.dispatchEvent(new CustomEvent('play-sample', { detail })),
      (await audio.body()).toString('base64'),
    )
    await expect(page.locator('.caption.user').nth(1)).toContainText(/昨天.*订单/, { timeout: 35000 })
    await expect(replies.nth(1)).toContainText('SC20260518')
    await expect(replies.first()).toContainText('回复片段')
    const snapshot = await state()
    const turns = buildTurns(snapshot)
    expect(turns).toHaveLength(2)
    const [query, original] = turns
    expect(original.input.id).toBe(initial.input.id)
    expect(original.responses[0]).toMatchObject({
      id: initial.responses[0].id,
      text: fragment,
      streaming: false,
      interrupted: true,
    })
    expect(turnStatus(original)).toBe('已打断')
    expect(original.events.filter((e) => e.type === 'runtime.interrupted' && e.data.generation)).toHaveLength(
      1,
    )
    expect(query.events.some((e) => e.type === 'audio.speech.started' && e.data.engine === 'rust')).toBe(true)
    expect(
      query.events.filter((e) => e.type === 'asr.completed' && e.data.model === 'whisper-base'),
    ).toHaveLength(1)
    expect(snapshot.tasks).toHaveLength(1)
    expect(query.jobs[0]).toMatchObject({ attempts: 1, status: 'completed', capabilityId: 'order.query' })
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
