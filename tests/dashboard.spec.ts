import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import express from 'express'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
test('普通登录显示监控大盘，助手本地预览、微调、保存、刷新和跨标签冲突', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const path = prefix + '/api/auth/dashboard'
  const settings = async () => (await page.request.get(path)).json()
  const open = page.getByRole('button', { name: '助手搭建' })
  const preview = page.getByRole('dialog', { name: '个人大盘预览' })
  const metrics = page.locator('[data-metric]')
  const writes: string[] = []
  page.on('request', (req) => {
    if (req.method() !== 'GET' && (/copilot\//.test(req.url()) || req.url().includes(path)))
      writes.push(req.url())
  })
  await page.goto(prefix + '/studio')
  await expect(page).toHaveURL(prefix + '/studio#overview')
  await expect(page.locator('.dm-monitor')).toContainText('管理员监控大盘')
  await expect(metrics).toHaveCount(6)
  await expect(page.locator('[data-metric="budget"]')).toBeVisible()
  const assistant = page.getByRole('dialog', { name: '运营助手' })
  const propose = async () => {
    await open.click()
    await assistant.getByLabel('配置需求').fill('大盘只看近24小时活跃会话、未承接意图和人工接待占比')
    await assistant.getByRole('button', { name: '预览大盘' }).click()
    await expect(preview).toBeVisible()
  }
  await propose()
  await expect(preview.locator('[data-preview]')).toHaveCount(3)
  await expect(preview).toContainText('当前人工接待数 / 所选会话数')
  await expect(preview.getByLabel('默认时间范围')).toHaveValue('day')
  await preview.getByRole('button', { name: '取消' }).click()
  await expect(metrics).toHaveCount(6)
  expect(writes).toEqual([])
  await propose()
  await preview.getByRole('button', { name: '上移 未承接意图' }).click()
  await preview.getByRole('button', { name: '保存个人大盘' }).click()
  await expect(preview).toHaveCount(0)
  await expect(metrics).toHaveCount(3)
  await expect(metrics.first()).toHaveAttribute('data-metric', 'missed')
  expect(writes.length).toBe(1)
  expect(await settings()).toEqual({ version: 1, metrics: ['missed', 'active', 'handoff'], range: 'day' })
  await page.reload()
  await expect(metrics).toHaveCount(3)
  await expect(page.getByLabel('时间范围', { exact: true })).toHaveValue('day')
  await page.setViewportSize({ width: 360, height: 640 })
  await page.getByRole('button', { name: '自定义指标' }).click()
  await expect(preview).toBeVisible()
  expect(await preview.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(1)
  const concurrent = await page.request.put(path, {
    data: { version: 1, metrics: ['active'], range: 'week' },
  })
  expect(concurrent.ok()).toBe(true)
  await preview.getByRole('button', { name: '保存个人大盘' }).click()
  await expect(preview.getByRole('alert')).toBeVisible()
  await preview.getByRole('button', { name: '重新加载' }).click()
  await expect(metrics).toHaveCount(1)
  await expect(page.getByLabel('时间范围', { exact: true })).toHaveValue('week')
})
test('运营大盘不提供预算或发布管理卡片，支持从模型页通过助手切换至个人大盘', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const account = { name: '运营同事', role: 'operator', password: randomUUID() }
  expect((await page.request.post(prefix + '/api/auth/users', { data: account })).ok()).toBeTruthy()
  expect(
    (
      await page.request.post(prefix + '/api/auth/login', {
        data: { name: account.name, password: account.password },
      })
    ).ok(),
  ).toBeTruthy()
  await page.goto(prefix + '/studio')
  await expect(page.locator('.dm-monitor')).toContainText('运营监控大盘')
  await expect(page.locator('[data-metric=missed]')).toBeVisible()
  await page.getByRole('button', { name: '自定义指标' }).click()
  const modal = page.getByRole('dialog', { name: '个人大盘预览' })
  await expect(modal.getByRole('button', { name: /待审发布|预算使用率|模型 Token 用量/ })).toHaveCount(0)
  await modal.getByRole('button', { name: '取消' }).click()
  await page.goto(prefix + '/studio#trace?tab=system')
  await expect(page.locator('h1')).toHaveText('系统 APM')
  await page.getByRole('button', { name: '运营助手', exact: true }).click()
  const panel = page.getByRole('dialog', { name: '运营助手' })
  await panel.getByLabel('助手模型').selectOption('dashboard')
  await panel.getByLabel('配置需求').fill('大盘只看预算使用率')
  await panel.getByRole('button', { name: '预览大盘' }).click()
  await expect(panel.getByRole('alert')).toContainText('当前角色不可用')
  await panel.getByRole('button', { name: /大盘只看近24小时模型成功率/ }).click()
  await panel.getByRole('button', { name: '预览大盘' }).click()
  await expect(modal).toBeVisible()
  await expect(modal.locator('[data-preview]')).toHaveCount(2)
  await modal.getByRole('button', { name: '保存个人大盘' }).click()
  await expect(modal).toHaveCount(0)
  await page.goto('about:blank')
  expect((await page.request.post(prefix + '/api/auth/logout', { data: {} })).ok()).toBe(true)
  expect(
    (
      await page.request.post(prefix + '/api/auth/login', {
        data: { name: account.name, password: account.password },
      })
    ).ok(),
  ).toBe(true)
  await page.goto(prefix + '/studio')
  await expect(page.locator('[data-metric]')).toHaveCount(2)
  await page.locator('[data-metric=latency]').click()
  await expect(page).toHaveURL(prefix + '/studio#trace?tab=system')
})
test('工作台模型建议先预览，保存后按真实记录展示 Token，管理大盘和会话样本分别统计', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const proposal = {
    target: 'dashboard',
    changes: [
      { key: 'mode', value: 'only' },
      { key: 'tokens', value: 'true' },
      { key: 'success', value: 'true' },
    ],
    summary: '请核对模型用量建议',
  }
  const incoming: unknown[] = []
  const server = express()
    .use(express.json())
    .post('/api/chat', (req, res) => {
      incoming.push(JSON.parse(req.body.messages.at(-1).content))
      res.json({
        message: { role: 'assistant', content: JSON.stringify(proposal) },
        done: true,
        prompt_eval_count: 8,
        eval_count: 14,
      })
    })
    .listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('missing port')
    const model = await page.request.post(prefix + '/api/models', {
      data: {
        name: '大盘助手回环测试',
        provider: 'ollama',
        model: 'dashboard-test',
        baseUrl: 'http://127.0.0.1:' + addr.port,
        stream: false,
        active: true,
      },
    })
    expect(model.status()).toBe(201)
    await page.goto(prefix + '/studio')
    await page.getByRole('button', { name: '助手搭建' }).click()
    const panel = page.getByRole('dialog', { name: '运营助手' })
    await panel.getByLabel('助手模型').selectOption('workspace')
    const prompt = '大盘只看模型Token和模型成功率'
    await panel.getByLabel('配置需求').fill(prompt)
    await panel.getByRole('button', { name: '生成配置建议' }).click()
    await expect(panel).toContainText(proposal.summary)
    expect(incoming).toEqual([{ prompt, lang: 'zh-CN', context: 'overview' }])
    await panel.getByRole('button', { name: '预览大盘' }).click()
    const dialog = page.getByRole('dialog', { name: '个人大盘预览' })
    await expect(dialog.locator('[data-preview=tokens] strong')).toHaveText('22')
    expect((await (await page.request.get(prefix + '/api/auth/dashboard')).json()).version).toBe(0)
    await dialog.getByRole('button', { name: '保存个人大盘' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.locator('[data-metric=success] strong')).toHaveText('100%')
    await expect(page.locator('[data-metric=tokens] strong')).toHaveText('22')
    await expect(page.locator('.ad-quality button').filter({ hasText: '会话内 Token 用量' })).toContainText(
      '—',
    )
    await page.locator('[data-metric=tokens]').click()
    await expect(page.locator('.dm-scope')).toContainText('模型 Token 用量')
    await expect(page.locator('.sap-call')).toHaveCount(1)
    await expect(page.locator('.sap-volume b')).toHaveText('22 Token')
    await page.goBack()
    await page.locator('.ad-quality button').filter({ hasText: '会话内 Token 用量' }).click()
    await expect(page.locator('.dm-scope')).toContainText('会话内 Token 用量')
    await expect(page.locator('.sap-call')).toHaveCount(0)
    await page.locator('.dm-scope button').click()
    await expect(page.locator('.sap-volume b')).toHaveText('22 Token')
  } finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
})
