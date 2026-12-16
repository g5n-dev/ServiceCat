import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import express from 'express'
import { test, expect } from '@playwright/test'
import { DASHSCOPE_ASR_MODEL } from '../models.ts'
import type { State } from '../shared.ts'

test('百炼语音识别 · 地域校验、测试、保留密钥和语音台导入录音', async ({ page, request }) => {
  const secret = 'fixture-' + randomUUID()
  const text = '我要查询订单 SC20260519'
  const app = express().use(express.json())
  const calls: string[] = []
  app.post('/api/v1/services/aigc/multimodal-generation/generation', (req, res) => {
    if (req.get('authorization') !== 'Bearer ' + secret) return res.sendStatus(401)
    const message = req.body.input?.messages?.[0]?.content?.[0]
    if (
      req.body.model !== DASHSCOPE_ASR_MODEL ||
      req.body.parameters?.format !== 'wav' ||
      message?.type !== 'input_audio'
    )
      return res.sendStatus(400)
    calls.push(message.input_audio.data)
    res.json({ output: { text } })
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('本机模拟服务不可用')
  const baseUrl = 'http://127.0.0.1:' + address.port + '/api/v1'
  const slug = 'asr-' + randomUUID().slice(0, 8)
  const root = '/t/' + slug
  const password = randomUUID()
  const state = async () => (await (await page.request.get(root + '/api/state')).json()) as State
  try {
    const tenant = await request.post('/api/tenants', { data: { slug, password, name: '语音验收' } })
    expect(tenant.status()).toBe(201)
    expect(
      (await page.request.post(root + '/api/auth/login', { data: { name: 'admin', password } })).ok(),
    ).toBeTruthy()
    await page.goto(root + '/studio#models?tab=asr', { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: '百炼语音识别', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const save = dialog.getByRole('button', { name: '保存模型' })
    const test = dialog.getByRole('button', { name: '测试连接' })
    const url = dialog.getByLabel('服务地址')
    const key = dialog.getByLabel('API Key')
    const model = dialog.getByLabel('模型 ID')
    await expect(model).toHaveValue(DASHSCOPE_ASR_MODEL)
    await expect(model).not.toBeEditable()
    await expect(dialog.getByRole('button', { name: '获取列表' })).toHaveCount(0)
    await expect(test).toBeDisabled()
    await dialog.getByLabel('工作空间 ID').fill('ws-preview')
    await expect(url).toHaveValue('https://ws-preview.cn-beijing.maas.aliyuncs.com/api/v1')
    await dialog.getByLabel('百炼地域').selectOption('ap-southeast-1')
    await expect(url).toHaveValue('https://ws-preview.ap-southeast-1.maas.aliyuncs.com/api/v1')
    await key.fill('sk-sp-test-only')
    await expect(test).toBeDisabled()
    await expect(save).toBeDisabled()
    await url.fill('https://example.test/api/v1')
    await expect(key).toHaveValue('')
    await key.fill(secret)
    await expect(test).toBeDisabled()
    await url.fill(baseUrl)
    await expect(save).toBeDisabled()
    await key.fill(secret)
    await test.click()
    await expect(dialog.getByRole('status')).toContainText('测试通过')
    await expect(dialog.getByLabel('设为默认语音识别')).toBeChecked()
    await save.click()
    const row = page.locator('.mg-row').filter({ hasText: DASHSCOPE_ASR_MODEL })
    await expect(row).toContainText('DashScope ASR')
    await expect(row).toContainText('默认')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.setViewportSize({ width: 390, height: 844 })
    await row.getByRole('button', { name: /编辑/ }).click()
    await expect(key).toHaveValue('')
    await expect(dialog).toContainText('已加密保存')
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy()
    await url.fill(baseUrl.replace('127.0.0.1', 'localhost'))
    await expect(test).toBeDisabled()
    await url.fill(baseUrl)
    await dialog.getByLabel('显示名称').fill('订单语音识别')
    await save.click()
    await expect(row).toContainText('订单语音识别')
    await row.getByRole('button', { name: '测试连接' }).click()
    await expect(row.getByRole('status')).toContainText('测试通过')
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatch(/^data:audio\/wav;base64,UklGR/)
    expect(JSON.stringify(await state())).not.toContain(secret)
    expect(
      await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state])),
    ).not.toContain(secret)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(root + '/studio#voice', { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: '关闭自动朗读' }).click()
    const wav = Buffer.from(calls[0].split(',')[1], 'base64')
    wav.writeInt16LE(512, 44)
    await page
      .locator('.voice-samples input[type=file]')
      .setInputFiles({ name: 'sample.wav', mimeType: 'audio/wav', buffer: wav })
    await expect
      .poll(async () =>
        (await state()).sessions.some((s) => s.messages.some((m) => m.role === 'user' && m.text === text)),
      )
      .toBeTruthy()
    expect(calls).toHaveLength(3)
    expect(calls[2]).toBe('data:audio/wav;base64,' + wav.toString('base64'))
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
