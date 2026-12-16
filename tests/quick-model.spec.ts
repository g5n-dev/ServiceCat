import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import { test, expect } from '@playwright/test'
import type { State } from '../shared.ts'

test('能力中心快速接入 · 测试草稿后可仅保存，也可将手填模型启用为默认', async ({ page, request }) => {
  const secret = 'fixture-' + randomUUID()
  const provider = express().use(express.json())
  const calls: string[] = []
  provider.use('/vendor/v1', (req, res, next) => {
    if (req.get('authorization') !== 'Bearer ' + secret) return res.status(401).json({ error: secret })
    next()
  })
  provider.get('/vendor/v1/models', (_req, res) =>
    res.json({ data: [{ id: 'chat-a' }, { id: 'chat-b' }, { id: 'chat-a' }] }),
  )
  provider.get('/manual/v1/models', (_req, res) => res.json({ data: [] }))
  provider.post(['/vendor/v1/chat/completions', '/manual/v1/chat/completions'], (req, res) => {
    calls.push(req.body.model)
    if (req.body.messages?.length !== 1 || req.body.messages[0]?.role !== 'user') return res.sendStatus(400)
    if (req.body.model === 'chat-b') return res.status(403).json({ error: secret })
    if (req.path.startsWith('/manual/') && req.get('authorization')) return res.sendStatus(403)
    res.json({ choices: [{ message: { role: 'assistant', content: 'test-ok' }, finish_reason: 'stop' }] })
  })
  const server = provider.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('本机模型测试服务未启动')
    const host = 'http://127.0.0.1:' + address.port
    const slug = 'quick-' + randomUUID().slice(0, 8)
    const root = '/t/' + slug
    const password = randomUUID()
    expect(
      (await request.post('/api/tenants', { data: { slug, name: '模型快速验收', password } })).status(),
    ).toBe(201)
    expect(
      (await page.request.post(root + '/api/auth/login', { data: { name: 'admin', password } })).ok(),
    ).toBeTruthy()
    const state = async () => (await (await page.request.get(root + '/api/state')).json()) as State
    const original = (await state()).models
    await page.goto(root + '/studio#capabilities')
    await page.getByRole('button', { name: 'OpenAI 兼容', exact: true }).click()
    await expect(page).toHaveURL(/#models\?tab=connect$/)
    const setup = page.locator('.mg-quick')
    const save = setup.getByRole('button', { name: '确认保存' })
    const discover = setup.getByRole('button', { name: '获取模型列表' })
    const probe = setup.getByRole('button', { name: '测试连接' })
    const key = setup.getByLabel('API Key')
    const url = setup.getByLabel('服务地址')
    const select = setup.getByLabel('选择已发现模型')
    const model = setup.getByLabel('模型 ID', { exact: true })
    await expect(save).toBeDisabled()
    await url.fill(host + '/vendor/v1/chat/completions')
    await key.fill('sk-sp-fixture')
    await expect(discover).toBeDisabled()
    await key.fill('bad')
    await discover.click()
    await expect(setup.getByRole('alert')).toContainText('HTTP 401')
    await expect(setup).not.toContainText(secret)
    await key.fill(secret)
    await discover.click()
    await expect(select.locator('option')).toHaveCount(3)
    await select.selectOption('chat-b')
    await probe.click()
    await expect(setup.getByRole('alert')).toContainText('HTTP 403')
    await expect(setup).not.toContainText(secret)
    await expect(save).toBeDisabled()
    await select.selectOption('chat-a')
    await expect(model).toHaveValue('chat-a')
    await probe.click()
    await expect(setup.getByRole('status')).toContainText('test-ok')
    await model.fill('chat-b')
    await expect(save).toBeDisabled()
    await select.selectOption('chat-a')
    await probe.click()
    await expect(save).toBeEnabled()
    await setup.getByLabel('显示名称').fill('业务测试')
    await expect(setup.getByLabel('设为默认对话模型')).not.toBeChecked()
    expect((await state()).models).toEqual(original)
    expect(
      await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state])),
    ).not.toContain(secret)
    await save.click()
    await expect(page.locator('.mg-row').filter({ hasText: '业务测试' })).toBeVisible()
    const first = await state()
    expect(first.models.find((m) => m.name === '业务测试')).toMatchObject({
      active: false,
      hasKey: true,
      baseUrl: host + '/vendor/v1',
      model: 'chat-a',
    })
    expect(JSON.stringify(first)).not.toContain(secret)
    await page.goto(root + '/studio#models?tab=connect')
    await expect(key).toHaveValue('')
    await page.setViewportSize({ width: 320, height: 640 })
    await page.getByRole('button', { name: '外观与语言' }).click()
    await page.getByRole('radio', { name: '深色', exact: true }).check()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.keyboard.press('Escape')
    await expect(setup.getByRole('heading', { level: 1 })).toHaveText('Connect an OpenAI-compatible model')
    await key.fill('temporary')
    await setup.getByLabel('Base URL').fill(host + '/manual/v1')
    await expect(key).toHaveValue('')
    await setup.getByRole('button', { name: 'Fetch models' }).click()
    await expect(setup.getByRole('alert')).toContainText('No models returned')
    await setup.getByLabel('Model ID', { exact: true }).fill('manual-chat')
    await setup.getByRole('button', { name: 'Test connection' }).click()
    await expect(setup.getByRole('status')).toContainText('test-ok')
    await setup.getByLabel('Use as default chat model').check()
    expect(await setup.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await setup.getByRole('button', { name: 'Confirm and save' }).click()
    await expect(page.locator('.mg-row').filter({ hasText: 'manual-chat' }).locator('.tag')).toHaveText(
      'Default',
    )
    const final = await state()
    expect(final.models.filter((m) => m.kind === 'chat' && m.active).map((m) => m.model)).toEqual([
      'manual-chat',
    ])
    expect(calls).toEqual(['chat-b', 'chat-a', 'chat-a', 'manual-chat'])
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
