import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { expect, test } from '@playwright/test'
import express from 'express'
import type { State } from '../shared'

test('仿真会话按次锁定沙盒，未配模拟结果不调用外部服务，显式退出后恢复调用', async ({ page }) => {
  const provider = express()
  const calls: string[] = []
  const speech: string[] = []
  provider.use((req, _res, next) => {
    if (req.path.startsWith('/v1/audio/')) speech.push(req.path)
    else calls.push(req.path)
    next()
  })
  // One silent PCM sample. Check that the browser forwards the exact TTS
  // bytes through the local transcription endpoint without opening a mic.
  const wav = Buffer.from('UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAAAAA==', 'base64')
  provider.post('/v1/audio/speech', express.json(), (req, res) => {
    if (!req.body.input.includes('订单')) return res.sendStatus(400)
    res.type('audio/wav').send(wav)
  })
  provider.post('/v1/audio/transcriptions', express.raw({ type: 'multipart/form-data' }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.includes(wav)) return res.sendStatus(400)
    res.json({ text: '语音查询北辰库存' })
  })
  provider.get('/stock', (_req, res) => res.json({ message: '接口库存 18 件' }))
  provider.post('/v1/chat/completions', (_req, res) =>
    res.json({
      choices: [{ message: { role: 'assistant', content: '模型回答蓝色' }, finish_reason: 'stop' }],
    }),
  )
  const server = provider.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('本地服务未启动')
    const host = 'http://127.0.0.1:' + address.port
    const password = randomUUID()
    const slug = 'sim-' + randomUUID().slice(0, 8)
    const prefix = '/t/' + slug
    const studio = prefix + '/studio#simulator'
    const state = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
    const setup = async (path: string, data: object) => {
      const response = await page.request.post(prefix + '/api/' + path, { data })
      expect(response.ok(), await response.text()).toBeTruthy()
    }
    expect(
      (await page.request.post('/api/tenants', { data: { slug, name: '沙盒验收', password } })).status(),
    ).toBe(201)
    await setup('auth/login', { name: 'admin', password })
    const cap = 'partner.stock'
    const common = { id: cap, name: '北辰库存', enabled: true, risk: 'low' }
    await setup('capabilities', {
      ...common,
      description: '查询库存',
      kind: 'http',
      method: 'GET',
      url: host + '/stock',
      timeoutMs: 5000,
    })
    const agent = (await state()).agents[0]
    await setup('agents', { ...agent, capabilityIds: [...agent.capabilityIds, cap] })
    await setup('rules', { ...common, type: cap, keywords: ['北辰库存'], capabilityId: cap, priority: 100 })
    await setup('models', {
      name: '本机对话模型',
      model: 'local-chat',
      baseUrl: host + '/v1',
      provider: 'openai',
      stream: false,
    })

    const voice = page.locator('.voice-page')
    const button = (name: string) => voice.getByRole('button', { name, exact: true })
    const dialog = page.getByRole('dialog', { name: '交互设置' })
    const finish = dialog.getByRole('button', { name: '完成', exact: true })
    const sandbox = dialog.getByRole('checkbox', { name: '使用沙盒' })
    const behavior = dialog.getByLabel('模拟行为')
    const result = dialog.getByLabel('模拟返回 JSON')
    const model = dialog.getByLabel('模拟模型回复')
    const send = async (text: string, expected: string) => {
      await voice.getByPlaceholder('也可以输入文字与智能体对话').fill(text)
      await button('发送文字').click()
      await expect(voice.locator('.caption.assistant').last()).toContainText(expected)
    }
    const query = '请查北辰库存'
    const chat = '你喜欢什么颜色'
    const mock = { message: '模拟库存 42 件' }
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(studio)
    await button('关闭自动朗读').click()
    await button('下一次会话 · 实际调用').click()
    await expect(sandbox).not.toBeChecked()
    await sandbox.check()
    await dialog.getByLabel('模拟能力').selectOption(cap)
    await behavior.selectOption('success')
    await result.fill('{')
    await finish.click()
    await expect(dialog.getByRole('alert')).toContainText('JSON')
    expect((await state()).sessions).toHaveLength(0)
    await result.fill(JSON.stringify(mock))
    await model.fill('模拟回答橙色')
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await finish.click()
    await button('虚拟形象').click()
    await expect(button('下一次会话 · 沙盒')).toBeVisible()
    await expect(voice).toContainText('语音识别和合成仍使用实际服务')
    await expect(button('开启自动朗读')).toBeVisible()
    await expect(button('发送文字')).toBeInViewport()
    await page.setViewportSize({ width: 1280, height: 820 })
    await send(query, mock.message)
    await send(chat, '模拟回答橙色')
    const first = await state()
    expect(first.sessions).toHaveLength(1)
    expect(first.sessions[0]).toMatchObject({
      channel: 'avatar',
      simulation: { sandbox: { tools: { [cap]: { kind: 'success', result: mock } }, model: '模拟回答橙色' } },
    })
    expect(first.tasks).toMatchObject([
      { capabilityId: cap, sandbox: true, status: 'completed', result: mock },
    ])
    expect(calls).toEqual([])
    for (const kind of ['asr', 'tts'])
      await setup('models', {
        kind,
        name: '本机语音 ' + kind,
        model: kind,
        provider: 'openai',
        baseUrl: host + '/v1',
      })
    await button('测试语音链路').click()
    await expect(voice.locator('.caption.user').last()).toContainText('语音查询北辰库存')
    await expect(voice.locator('.caption.assistant').last()).toContainText(mock.message)
    expect(speech).toEqual(['/v1/audio/speech', '/v1/audio/transcriptions'])
    expect(calls).toEqual([])

    // Reopen via the session link, which does not have the original form's memory.
    await page.goto(studio + '/' + first.sessions[0].id)
    await page.reload()
    await button('关闭自动朗读').click()
    await button('当前会话 · 沙盒').click()
    await expect(sandbox).toBeChecked()
    await expect(sandbox).toBeDisabled()
    await expect(model).toHaveValue('模拟回答橙色')
    await expect(model).toBeDisabled()
    await finish.click()
    await button('结束通话').click()
    await button('下一次会话 · 沙盒').click()
    await behavior.selectOption('missing')
    await model.fill('')
    await finish.click()
    await send(query, '沙盒未配置模拟数据')
    await send(chat, '沙盒未配置模拟模型回复')
    expect(calls).toEqual([])

    await button('结束通话').click()
    await button('下一次会话 · 沙盒').click()
    await sandbox.uncheck()
    await finish.click()
    await expect(button('下一次会话 · 实际调用')).toBeVisible()
    await send(query, '接口库存 18 件')
    await send(chat, '模型回答蓝色')
    await expect(button('当前会话 · 实际调用')).toBeVisible()
    expect(calls).toEqual(['/stock', '/v1/chat/completions'])
    const final = await state()
    expect(final.sessions).toHaveLength(3)
    expect(final.sessions.find((s) => s.status === 'active')?.simulation).toEqual({ delayMs: 0, fail: false })
    expect(final.sessions.find((s) => s.id === first.sessions[0].id)?.simulation).toEqual(
      first.sessions[0].simulation,
    )

    // Follow the same sessions into reporting, task details and the inspector.
    // The live control is also a simulation, but it did contact the service.
    await page.setViewportSize({ width: 1440, height: 900 })
    const source = page.getByLabel('数据来源')
    await page.goto(prefix + '/studio#overview')
    const recent = page.locator('button.ad-session')
    await expect(recent).toHaveCount(3)
    await source.selectOption('production')
    await expect(recent).toHaveCount(1)
    await expect(recent).not.toContainText('沙盒')
    await source.selectOption('sandbox')
    await expect(recent).toHaveCount(2)
    await expect(recent.filter({ hasText: '沙盒' })).toHaveCount(2)
    await recent.last().click()
    await page.getByRole('button', { name: '会话信息', exact: true }).click()
    await expect(page.locator('.ins-scroll .kv').filter({ hasText: '数据来源' })).toContainText('沙盒')
    await page.goto(prefix + '/studio#insights')
    await source.selectOption('sandbox')
    await expect(page.locator('.ad-intent .ad-person').first()).toContainText('沙盒')
    await source.selectOption('production')
    await expect(page.locator('.ad-intent .ad-person').first()).toBeVisible()
    await expect(page.locator('.ad-intent .ad-person').filter({ hasText: '沙盒' })).toHaveCount(0)
    await page.goto(prefix + '/studio#executions')
    const jobs = page.locator('button.op-jobs')
    const simulated = jobs.filter({ hasText: '沙盒' })
    await expect(simulated).toHaveCount(final.tasks.filter((t) => t.sandbox).length)
    await simulated.last().click()
    await expect(page.locator('.op-detail h2')).toContainText('沙盒')
    await jobs.filter({ hasNotText: '沙盒' }).first().click()
    await expect(page.locator('.op-detail h2')).not.toContainText('沙盒')
    expect(calls).toEqual(['/stock', '/v1/chat/completions'])
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
