import { once } from 'node:events'
import express from 'express'
import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { TokensReport, TokenBucket } from '../usage'

test('工作台调用实时更新 Token 用量，分辨缺报并只为会话打开链路', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const provider = express().use(express.json())
  const replies = [
    { prompt_tokens: 34, completion_tokens: 7, total_tokens: 41 },
    undefined,
    { total_tokens: 25 },
  ]
  provider.post('/v1/chat/completions', (_req, res) => {
    const guide = JSON.stringify({ target: 'guide', changes: [], summary: '请说明期望的通过率。' })
    res.json({
      choices: [{ message: { content: replies.length === 3 ? '你好，欢迎咨询' : guide } }],
      usage: replies.shift(),
    })
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('本机测试服务不可用')
    const model = await page.request.post(api + '/models', {
      data: {
        name: '本机统计模型',
        provider: 'openai',
        model: 'token-fixture',
        baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
        apiKey: 'local-fixture-only',
        active: true,
        stream: false,
      },
    })
    expect(model.status()).toBe(201)
    await page.goto(prefix + '/studio#billing')
    await expect(page.getByText('所选范围内没有模型调用')).toBeVisible()
    const session = await (
      await page.request.post(api + '/sessions', { data: { channel: 'chat', agentId: 'mia' } })
    ).json()
    expect(
      (
        await page.request.post(api + '/sessions/' + session.id + '/messages', { data: { text: '你好' } })
      ).ok(),
    ).toBe(true)
    const metric = (key: string) => page.locator('[data-token="' + key + '"] strong')
    await expect(metric('total')).toHaveText('41')
    await page.getByRole('button', { name: '运营助手', exact: true }).click()
    const panel = page.getByRole('dialog', { name: '运营助手' })
    await panel.getByLabel('助手模型').selectOption('workspace')
    await panel.getByLabel('配置需求', { exact: true }).fill('如何设置通过率')
    await panel.getByRole('button', { name: '生成配置建议' }).click()
    await expect(panel.locator('.ops-usage')).toHaveText(
      /^输入 Token ≈ [\d,]+ · 输出 Token ≈ [\d,]+ · 总 Token ≈ [\d,]+$/,
    )
    const localTotal = Number(
      (await panel.locator('.ops-usage').innerText()).replaceAll(',', '').split(' ').at(-1),
    )
    expect(localTotal).toBeGreaterThan(0)
    await panel.getByRole('button', { name: '修改需求' }).click()
    await panel.getByRole('button', { name: '生成配置建议' }).click()
    await expect(panel.locator('.ops-usage')).toHaveText(
      /^输入 Token ≈ [\d,]+ · 输出 Token ≈ [\d,]+ · 总 Token 25$/,
    )
    await panel.getByRole('button', { name: '收起助手' }).click()
    await expect(metric('count')).toHaveText('3')
    await expect(metric('total')).toHaveText('≈ ' + (66 + localTotal).toLocaleString('en-US'))
    await expect(metric('input')).toHaveText(/^≈ /)
    await expect(metric('output')).toHaveText(/^≈ /)
    await expect(metric('estimated')).toHaveText('2')
    await expect(page.locator('.tu-sources')).toHaveText('全量估算 1 · 混合估算 1')
    await expect(metric('missing')).toHaveText('1')
    await expect(page.locator('.ad-call:disabled')).toHaveCount(2)
    await page.getByLabel('筛选功能').selectOption('copilot')
    await expect(metric('total')).toHaveText('≈ ' + (25 + localTotal).toLocaleString('en-US'))
    await expect(metric('input')).toHaveText(/^≈ /)
    await expect(page.locator('.ad-call').first()).toContainText('25 Token混合估算')
    await expect(page.locator('.ad-call').last()).toContainText('全量估算')
    await expect(page.locator('.ad-call').first()).not.toContainText('¥')
    await expect(page.locator('.ad-call:enabled')).toHaveCount(0)
    await page.getByLabel('筛选功能').selectOption('chat')
    await expect(metric('total')).toHaveText('41')
    await page.locator('.ad-call').click()
    await expect(page.locator('.apm-node[data-kind="model"]')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.apm-detail')).toContainText('总 Token41')
    expect(page.url()).toContain(prefix + '/studio#trace/' + session.id + '?view=apm&node=')
    await page.goBack()
    await expect(page.getByLabel('筛选功能')).toHaveValue('chat')
    expect(replies).toHaveLength(0)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('统计加载重试、服务端自然日跨度、筛选交集、窄屏深色英文与键盘趋势提示', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const row: TokenBucket = {
    id: 'a',
    model: 'example-chat',
    day: '2026-01-02',
    scene: 'chat',
    count: 1,
    input: 240,
    output: 80,
    total: 320,
    inputReported: 1,
    outputReported: 1,
    totalReported: 1,
    reported: 1,
    partial: 0,
    missing: 0,
    local: 0,
    mixed: 0,
    inputEstimated: 0,
    outputEstimated: 0,
    totalEstimated: 0,
  }
  const report: TokensReport = {
    today: '2026-01-02',
    days: 90,
    timeZone: 'Asia/Shanghai',
    rows: [
      row,
      {
        ...row,
        day: '2025-12-27',
        scene: 'prompt',
        id: 'b',
        model: 'example-preview',
        input: 320,
        output: 110,
        total: 430,
      },
      { ...row, day: '2025-12-26' },
      { ...row, day: '2025-10-05' },
      { ...row, day: '2026-01-01', id: 'z', model: 'measured-zero', input: 0, output: 0, total: 0 },
    ],
  }
  let failed = false
  await page.route('**/api/usage/tokens', (route) => {
    if (!failed) {
      failed = true
      return route.fulfill({ status: 503, json: { error: '测试失败' } })
    }
    return route.fulfill({ json: report })
  })
  await page.goto(prefix + '/studio#billing')
  const panel = page.locator('.tu-panel')
  await expect(panel.getByRole('alert')).toContainText('无法加载')
  await panel.getByRole('button', { name: '重试' }).click()
  const sum = page.locator('[data-token=total] strong')
  await expect(sum).toHaveText('750')
  const click = async (name: string) => panel.getByRole('button', { name, exact: true }).click()
  await click('今天')
  await expect(sum).toHaveText('320')
  await click('近 30 天')
  await expect(sum).toHaveText('1,070')
  await click('近 90 天')
  await expect(sum).toHaveText('1,390')
  const bars = panel.locator('.tu-bars button')
  await expect(bars).toHaveCount(90)
  await bars.last().focus()
  await page.keyboard.press('Home')
  await expect(panel.locator('.tu-current')).toContainText('2025-10-05')
  await page.getByLabel('筛选模型').selectOption('z')
  await expect(sum).toHaveText('0')
  await page.getByLabel('筛选功能').selectOption('prompt')
  await expect(panel).toContainText('所选范围内没有模型调用')
  await click('清除筛选')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: '深色', exact: true }).check()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(panel).toContainText('Daily usage')
  await expect(panel).not.toContainText(/[\u4e00-\u9fff]/)
  expect(
    await page.locator('.page.ad').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1)
})

test('跨租户按功能与模型名合并，隔离调用原文，个人配对触发独立的用量刷新', async ({ page }) => {
  const first = await newWorkspace(page)
  const second = await newWorkspace(page)
  const slug = first.prefix.slice(3)
  const other = second.prefix.slice(3)
  const model = 'shared-' + slug
  const secret = 'private-' + other
  const provider = express().use(express.json())
  provider.post('/v1/chat/completions', (_req, res) => {
    res.json({
      choices: [{ message: { content: secret } }],
      usage: { prompt_tokens: 22, completion_tokens: 8, total_tokens: 30 },
    })
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('本机测试服务不可用')
    for (const { prefix } of [first, second]) {
      const api = prefix + '/api'
      const added = await page.request.post(api + '/models', {
        data: {
          name: 'local-' + prefix.slice(3),
          model,
          provider: 'openai',
          baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
          apiKey: 'local-fixture-only',
          active: true,
          stream: false,
        },
      })
      expect(added.status()).toBe(201)
      const session = await (
        await page.request.post(api + '/sessions', { data: { channel: 'chat', agentId: 'mia' } })
      ).json()
      expect(
        (
          await page.request.post(api + '/sessions/' + session.id + '/messages', { data: { text: '你好' } })
        ).ok(),
      ).toBe(true)
    }
    const api = first.prefix + '/api'
    await page.goto(first.prefix + '/studio#billing')
    const tenant = page.getByLabel('筛选租户')
    await expect(tenant).toHaveCount(0)
    expect((await page.request.get(api + '/usage/tokens?scope=all')).status()).toBe(403)
    const total = page.locator('[data-token="total"] strong')
    await expect(total).toHaveText('30')
    const budget = page.locator('.tu-cost')
    const previous = await budget.innerText()
    // The local bridge takes the place of a personal client; no CLI or paid service runs.
    const pair = await page.request.post(api + '/copilot/pair', {
      data: { prompt: '如何调整评测', lang: 'zh-CN', context: '评测' },
    })
    expect(pair.ok()).toBeTruthy()
    const { code } = await pair.json()
    const bridge = (data: unknown) =>
      page.request.post(api + '/copilot/bridge', { headers: { Authorization: 'Bearer ' + code }, data })
    expect((await bridge({ action: 'read' })).ok()).toBe(true)
    expect(
      (await bridge({ action: 'propose', proposal: { target: 'guide', changes: [], summary: secret } })).ok(),
    ).toBe(true)
    await expect(total).toHaveText(/^≈ /)
    await expect(page.locator('.ad-call:disabled')).toContainText('个人配对 · 预算外')
    expect(await budget.innerText()).toBe(previous)
    const modelSelect = page.getByLabel('筛选模型')
    const scene = page.getByLabel('筛选功能')
    await modelSelect.selectOption('personal-token-plan')
    await expect(page.locator('[data-token="count"] strong')).toHaveText('1')
    const personal = await total.innerText()
    let requested = 0
    page.on('request', (r) => {
      if (r.url().endsWith('/api/usage/tokens?scope=all')) requested++
    })
    await page.goto('/studio#billing')
    await expect(budget).toBeVisible()
    await expect(tenant).toHaveValue('')
    expect(requested).toBe(0)
    const load = page.waitForResponse((r) => r.url().endsWith('/api/usage/tokens?scope=all'))
    await tenant.selectOption('all')
    const report: TokensReport = await (await load).json()
    expect(JSON.stringify(report)).not.toContain(secret)
    const matching = report.rows.filter((r) => r.model === model)
    expect(matching).toHaveLength(2)
    expect(new Set(matching.map((r) => r.tenantId))).toEqual(new Set([slug, other]))
    await expect(budget).toHaveCount(0)
    await expect(page.locator('.ad-call')).toHaveCount(0)
    await expect(page.getByText('设置单价与预算')).toHaveCount(0)
    await modelSelect.selectOption(model)
    await scene.selectOption('chat')
    await expect(total).toHaveText('60')
    const details = page.locator('.tu-aggregate')
    await expect(details).toHaveCount(2)
    await expect(page.locator('.tu-aggregates')).not.toContainText(secret)
    await page.getByRole('button', { name: '按模型', exact: true }).click()
    await expect(page.locator('.tu-list button')).toHaveCount(1)
    await expect(page.locator('.tu-list')).toContainText('2 次调用')
    await page.getByRole('button', { name: '按租户', exact: true }).click()
    await page.locator('.tu-list button').filter({ hasText: slug }).click()
    await expect(total).toHaveText('30')
    await expect(details).toHaveCount(1)
    await tenant.selectOption('tenant:' + other)
    await expect(modelSelect).toHaveValue('')
    await expect(details).toContainText(other)
    await scene.selectOption('copilot')
    await expect(page.getByText('所选范围内没有模型调用')).toBeVisible()
    await tenant.selectOption('tenant:' + slug)
    await expect(total).toHaveText(personal)
    await expect(details).toContainText('阿里云 Token Plan')
    await page.getByRole('button', { name: '外观与语言' }).click()
    await page.getByRole('radio', { name: '深色', exact: true }).check()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.keyboard.press('Escape')
    await expect(details).toContainText('Alibaba Cloud Token Plan')
    await page.setViewportSize({ width: 320, height: 568 })
    expect(
      await page.locator('.page.ad').evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1)
    await page.getByRole('button', { name: 'Back to current tenant' }).click()
    await expect(page.getByLabel('Filter by tenant')).toHaveValue('')
    await expect(page.locator('.tu-aggregates')).toHaveCount(0)
    await expect(budget).toBeVisible()
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('同一连接当天换模型后，历史用量、调用明细和配置总账可以分别核对', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const provider = express().use(express.json())
  provider.post('/v1/chat/completions', (req, res) => {
    const input = req.body.model === 'chat-a' ? 8 : 21
    res.json({
      choices: [{ message: { content: '您好' } }],
      usage: { prompt_tokens: input, completion_tokens: 2, total_tokens: input + 2 },
    })
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('本机测试服务不可用')
    const created = await page.request.post(api + '/models', {
      data: {
        name: '客服主线',
        provider: 'openai',
        model: 'chat-a',
        baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
        apiKey: 'local-fixture-only',
        active: true,
        stream: false,
      },
    })
    expect(created.status()).toBe(201)
    const { id } = await created.json()
    const session = await (await page.request.post(api + '/sessions', { data: { agentId: 'mia' } })).json()
    const call = async () =>
      expect(
        (
          await page.request.post(api + '/sessions/' + session.id + '/messages', { data: { text: '你好' } })
        ).ok(),
      ).toBe(true)
    await call()
    const updated = await page.request.put(api + '/models/' + id, { data: { model: 'chat-b' } })
    expect(updated.ok()).toBe(true)
    await call()
    await page.goto(prefix + '/studio#billing')
    const total = page.locator('[data-token=total] strong')
    await expect(total).toHaveText('33')
    await page.getByRole('button', { name: '按模型', exact: true }).click()
    const split = page.locator('.tu-list button')
    await expect(split).toHaveCount(2)
    await split.filter({ hasText: 'chat-a' }).click()
    await expect(total).toHaveText('10')
    await expect(page.locator('.ad-call')).toHaveCount(1)
    await expect(page.locator('.ad-call')).toContainText('chat-a')
    await page.getByLabel('筛选模型').selectOption({ label: '客服主线 · chat-b' })
    await expect(total).toHaveText('23')
    await expect(page.locator('.ad-call')).toContainText('chat-b')
    await page.locator('.tu-budget .ad-quality button').click()
    await expect(total).toHaveText('33')
    await expect(page.locator('.ad-call')).toHaveCount(2)
    await expect(page.locator('.tu-budget')).toContainText('2 次调用')
    expect((await page.request.delete(api + '/models/' + id)).ok()).toBe(true)
    const historical = '历史配置 · ' + id.slice(0, 8)
    const budget = page.locator('.tu-budget .ad-quality button')
    await expect(budget).toContainText(historical)
    await expect(budget).not.toContainText('chat-b')
    await page.getByLabel('筛选模型').selectOption({ label: historical + ' · chat-a' })
    await expect(total).toHaveText('10')
    await expect(page.locator('.ad-call')).toHaveCount(1)
    await budget.click()
    await expect(total).toHaveText('33')
    await expect(page.getByLabel('筛选模型')).toHaveAttribute('title', historical + ' · 全部模型')
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
