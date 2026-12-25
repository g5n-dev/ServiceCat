import { once } from 'node:events'
import { createServer } from 'node:http'
import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import { MINIMAX_VOICE, MINIMAX_TTS_MODELS } from '../models'

test('MiniMax TTS 预设可切换模型，试调并保存', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url !== '/v1/t2a_v2' || JSON.parse(body).model !== MINIMAX_TTS_MODELS[1])
      return res.writeHead(400).end()
    res
      .writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end('data: {"data":{"audio":"00ff","status":2},"base_resp":{"status_code":0}}\n\n')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error()
    await page.goto(prefix + '/studio#models?tab=tts')
    await page.getByRole('button', { name: 'MiniMax 语音合成', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByLabel('音色 ID')).toHaveValue(MINIMAX_VOICE)
    await dialog.getByLabel('模型 ID', { exact: true }).selectOption(MINIMAX_TTS_MODELS[1])
    await dialog.getByLabel('服务地址').fill('http://127.0.0.1:' + address.port + '/v1')
    await dialog.getByLabel('API Key').fill('local-fixture')
    await dialog.getByRole('button', { name: '测试连接' }).click()
    await expect(dialog).toContainText('语音合成成功')
    await dialog.getByRole('button', { name: '保存模型' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.locator('body')).toContainText(MINIMAX_TTS_MODELS[1])
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
