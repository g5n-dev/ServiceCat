import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import { expect, test as base, type Page } from '@playwright/test'

const test = base.extend<{ local: { host: string; calls: string[] } }>({
  local: async ({}, use) => {
    const calls: string[] = []
    const app = express()
    app.use((req, res) => {
      calls.push(req.path)
      res.json({
        choices: [{ message: { role: 'assistant', content: '本地服务已被调用' }, finish_reason: 'stop' }],
      })
    })
    const server = app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('未启动测试服务')
      await use({ host: 'http://127.0.0.1:' + address.port, calls })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  },
})

async function setup(page: Page, host: string, section: string) {
  const slug = 'ux-' + randomUUID().slice(0, 8)
  const password = randomUUID()
  const root = '/t/' + slug
  expect(
    (await page.request.post('/api/tenants', { data: { name: '沙盒交互验证', slug, password } })).status(),
  ).toBe(201)
  const post = async (path: string, data: object) => {
    const response = await page.request.post(root + '/api/' + path, { data })
    expect(response.ok(), await response.text()).toBeTruthy()
  }
  await post('auth/login', { name: 'admin', password })
  await post('models', {
    name: '本机服务',
    model: 'local-chat',
    baseUrl: host + '/v1',
    provider: 'openai',
    stream: false,
  })
  for (const id of ['first', 'second'])
    await post('capabilities', {
      id,
      name: '模拟能力' + id,
      description: '',
      kind: 'http',
      method: 'GET',
      enabled: true,
      risk: 'low',
      timeoutMs: 3000,
      url: host + '/' + id,
    })
  await page.goto(root + '/studio#' + section)
  const voice = page.locator('.voice-page')
  const action = (name: string) => voice.getByRole('button', { name, exact: true })
  const settings = page.getByRole('dialog', { name: '交互设置' })
  const mock = settings.getByLabel('使用沙盒')
  const finish = settings.getByRole('button', { name: '完成' })
  const enable = async () => {
    await action('关闭自动朗读').click()
    await action('交互设置').click()
    await mock.check()
    await settings.getByLabel('模拟模型回复').fill('只使用演练结果')
    await finish.click()
  }
  return { voice, action, settings, mock, finish, enable }
}

test('取消交互设置后仍沿用已确认的沙盒，不能向真实模型发送下一条消息', async ({ page, local }) => {
  const { action, voice, mock, enable } = await setup(page, local.host, 'simulator')
  await enable()
  await action('交互设置').click()
  await mock.uncheck()
  await page.keyboard.press('Escape')
  await voice.getByPlaceholder('也可以输入文字与智能体对话').fill('你最喜欢什么颜色')
  await action('发送文字').click()
  await expect(voice.locator('.caption.assistant')).toBeVisible()
  expect(local.calls).toEqual([])
  await expect(voice.locator('.caption.assistant')).toContainText('只使用演练结果')
  await expect(action('当前会话 · 沙盒')).toBeVisible()
})

test('小屏切换仿真频道保留输入草稿，反复切换沙盒后仍可恢复模型设置', async ({ page, local }) => {
  await page.setViewportSize({ width: 320, height: 680 })
  const { action, voice, mock, settings, finish, enable } = await setup(page, local.host, 'voice?tab=phone')
  const input = voice.getByPlaceholder('也可以输入文字与智能体对话')
  await enable()
  await input.fill('编辑中的测试输入')
  await action('实时语音').click()
  await expect(action('下一次会话 · 沙盒')).toBeVisible()
  await expect(input).toHaveValue('编辑中的测试输入')
  await action('交互设置').click()
  await mock.uncheck()
  await expect(mock).toBeVisible()
  await mock.check()
  await expect(settings.getByLabel('模拟模型回复')).toHaveValue('只使用演练结果')
  expect(await settings.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await finish.click()
  expect(local.calls).toEqual([])
})

test('试调切换真实与模拟模式不清除已编辑的 JSON，选择未配置后不提交旧数据', async ({ page, local }) => {
  await setup(page, local.host, 'capabilities')
  await page.locator('button.st-cap').filter({ hasText: '模拟能力first' }).click()
  await page.getByRole('button', { name: '测试能力', exact: true }).click()
  const trial = page.getByRole('dialog', { name: '能力试调' })
  const mock = trial.getByLabel('使用沙盒')
  const behavior = trial.getByLabel('模拟行为')
  const result = trial.getByLabel('模拟返回 JSON')
  await mock.check()
  await behavior.selectOption('success')
  await result.fill('{')
  await trial.getByRole('button', { name: '运行沙盒试调' }).click()
  await expect(result).toBeFocused()
  await expect(trial.getByRole('alert')).toContainText('合法 JSON')
  await result.fill('{"receipt":"草稿编号"}')
  await mock.uncheck()
  await mock.check()
  await expect(behavior).toHaveValue('success')
  await expect(result).toHaveValue('{"receipt":"草稿编号"}')
  await behavior.selectOption('missing')
  await trial.getByRole('button', { name: '运行沙盒试调' }).click()
  await expect(trial.getByRole('alert')).toContainText('沙盒未配置模拟数据')
  await behavior.selectOption('success')
  await expect(result).toHaveValue('{"receipt":"草稿编号"}')
  await trial.getByRole('button', { name: '运行沙盒试调' }).click()
  await expect(trial.getByRole('status')).toContainText('草稿编号')
  expect(local.calls).toEqual([])
})

test('沙盒评估定位隐藏的错误字段，修复并返回配置后保留所选能力和输入', async ({ page, local }) => {
  await page.setViewportSize({ width: 375, height: 720 })
  await setup(page, local.host, 'evaluations')
  await page.getByRole('button', { name: '沙盒评估', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '沙盒评估' })
  const select = dialog.getByLabel('模拟能力', { exact: true })
  const behavior = dialog.getByLabel('模拟行为')
  const result = dialog.getByLabel('模拟返回 JSON')
  const run = dialog.getByRole('button', { name: '运行沙盒评估' })
  await select.selectOption('first')
  await behavior.selectOption('success')
  await result.fill('{')
  await select.selectOption('second')
  await behavior.selectOption('success')
  await result.fill('{"answer":"第二组"}')
  await run.click()
  await expect(dialog.getByRole('alert')).toContainText('first')
  await expect(select).toHaveValue('first')
  await expect(result).toBeFocused()
  await expect(result).toBeInViewport()
  await result.fill('{"answer":"第一组"}')
  await select.selectOption('second')
  await run.click()
  await dialog.getByRole('button', { name: '返回配置' }).click()
  await expect(select).toHaveValue('second')
  await expect(result).toHaveValue('{"answer":"第二组"}')
  expect(local.calls).toEqual([])
})

test('侧栏切换仿真频道时沿用沙盒，文字不会触达模型服务', async ({ page, local }) => {
  const { action, voice, enable } = await setup(page, local.host, 'simulator')
  await enable()
  await page.locator('.sidebar .subnav').getByRole('button', { name: '虚拟形象', exact: true }).click()
  await expect(page).toHaveURL(/#simulator\?tab=avatar$/)
  await voice.getByPlaceholder('也可以输入文字与智能体对话').fill('这是什么颜色')
  await action('发送文字').click()
  await expect(voice.locator('.caption.assistant')).toBeVisible()
  expect(local.calls).toEqual([])
  await expect(voice.locator('.caption.assistant')).toContainText('只使用演练结果')
})
