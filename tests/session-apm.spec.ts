import { once } from 'node:events'
import express from 'express'
import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { EventRecord } from '../shared'

test('会话 APM 按字段区分本地估算与模型上报，拆分总数和明确零不污染合计', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const reports = [
    { total_tokens: 35 },
    { prompt_tokens: 0, completion_tokens: 0 },
    { completion_tokens: 6 },
    undefined,
  ]
  const provider = express().use(express.json())
  provider.post('/v1/chat/completions', (_req, res) => {
    const usage = reports.shift()
    setTimeout(() => res.json({ choices: [{ message: { content: '您希望了解哪些服务？' } }], usage }), 15)
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('本机测试服务不可用')
    const saved = await page.request.post(api + '/models', {
      data: {
        name: '用量对照',
        model: 'counts',
        provider: 'openai',
        active: true,
        stream: false,
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      },
    })
    expect(saved.status()).toBe(201)
    const { id } = await (await page.request.post(api + '/sessions', { data: { agentId: 'mia' } })).json()
    const send = async () => {
      const reply = await page.request.post(api + '/sessions/' + id + '/messages', { data: { text: '你好' } })
      expect(reply.ok()).toBe(true)
    }
    await send()
    await send()
    await page.goto(prefix + '/studio#trace/' + id + '?view=apm')
    const rows = page.locator('.apm-models tbody tr')
    const summary = page.locator('.apm-summary > div').last()
    const detail = page.locator('.apm-detail')
    await expect(rows).toHaveCount(2)
    await expect(summary.locator('b')).toHaveText('35')
    await expect(summary.locator('small')).toHaveText(/^输入 ≈ \d+ · 输出 ≈ \d+$/)
    await expect(rows.first().locator('td').nth(3)).toHaveText('—')
    await expect(rows.first().locator('td').nth(7)).toHaveText('0')
    await expect(rows.first()).not.toContainText('≈')
    await rows.last().getByRole('button').click()
    await expect(detail).toContainText('总 Token35')
    await expect(detail).toContainText(/平均输出速率≈ [\d.]+ tok\/s/)
    await expect(detail).toContainText('总量由模型上报，输入和输出按本地估算比例拆分')
    await send()
    await send()
    await expect(rows).toHaveCount(4)
    const { events }: { events: EventRecord[] } = await (await page.request.get(api + '/state')).json()
    const results = events.filter((e) => e.sessionId === id && e.type === 'model.completed')
    expect(results).toHaveLength(4)
    const total = results.reduce((n, e) => n + Number(e.data.totalTokens), 0)
    await expect(summary.locator('b')).toHaveText('≈ ' + total.toLocaleString('en-US'))
    await expect(rows.first().locator('td').nth(7)).toHaveText(/^≈ [\d,]+$/)
    await expect(rows.nth(1).locator('td').nth(5)).toHaveText(/^≈ [\d,]+$/)
    await expect(rows.nth(1).locator('td').nth(6)).toHaveText('6')
    await expect(rows.nth(1).locator('td').nth(8)).toHaveText(/^[\d.]+ tok\/s$/)
    await rows.first().getByRole('button').click()
    await expect(detail).toContainText('总 Token≈ ')
    await expect(detail).toContainText('≈ 表示本地估算')
    await page.getByRole('button', { name: '外观与语言' }).click()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.keyboard.press('Escape')
    await expect(detail).toContainText('≈ marks a local estimate.')
    await rows.last().getByRole('button').click()
    await expect(detail).toContainText('The model reported the total.')
    expect(reports).toHaveLength(0)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('会话 APM 顺着多意图依赖定位到模型调用、原始事件和失败轮次', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const provider = express().use(express.json())
  let failure = false
  provider.post('/v1/chat/completions', (_req, res) => {
    if (failure) return res.status(503).json({ error: { message: '模型服务暂时不可用' } })
    res.type('text/event-stream')
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '您好，' } }] }) + '\n\n')
    setTimeout(
      () =>
        res.end(
          'data: ' +
            JSON.stringify({
              choices: [{ delta: { content: '很高兴为您服务。' } }],
              usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
            }) +
            '\n\ndata: [DONE]\n\n',
        ),
      45,
    )
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('本机测试服务不可用')
    const result = await page.request.post(api + '/models', {
      data: {
        name: '客服模型',
        provider: 'openai',
        model: 'support-chat',
        baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
        apiKey: 'local-fixture-only',
        active: true,
        stream: true,
      },
    })
    expect(result.status()).toBe(201)
    const session = await (
      await page.request.post(api + '/sessions', {
        data: { channel: 'chat', agentId: 'mia', name: '售后咨询' },
      })
    ).json()
    const send = async (text: string) =>
      expect(
        (await page.request.post(api + '/sessions/' + session.id + '/messages', { data: { text } })).ok(),
      ).toBeTruthy()
    await send('你好')
    failure = true
    await send('你好呀')
    await send('查昨天的订单，没发货就取消，另外营业时间')
    await page.goto(prefix + '/studio#trace/' + session.id)
    await page.getByRole('button', { name: '会话 APM' }).click()
    const graph = page.locator('.apm-plane')
    const node = (kind: string) => graph.locator('[data-kind=' + kind + ']')
    await expect(node('intent')).toHaveCount(3)
    await expect(node('tool').first()).toBeVisible()
    expect(await graph.locator('svg > g').count()).toBeGreaterThanOrEqual(
      (await graph.locator('.apm-node').count()) - 1,
    )
    await page.getByRole('button', { name: '适应画布' }).click()
    await expect(page.locator('.apm-summary')).toContainText('输入 100 · 输出 5')
    const rows = page.locator('.apm-models tbody tr')
    await expect(rows).toHaveCount(2)
    await rows.first().getByRole('button').click()
    await expect(node('model')).toHaveClass(/error/)
    const detail = page.locator('.apm-detail')
    await expect(detail.locator('.apm-failure')).toBeVisible()
    await page.getByRole('button', { name: '上一轮', exact: true }).click()
    await expect(node('model')).toHaveAttribute('aria-pressed', 'true')
    await expect(detail).toContainText('support-chat')
    await expect(detail).toContainText('openai')
    await expect(detail).toContainText('总 Token105')
    await expect(detail).toContainText('tok/s')
    await expect(detail.locator('.apm-events button')).toHaveCount(3)
    await expect(page.locator('.apm')).not.toContainText('local-fixture-only')
    await node('input').click()
    await expect(detail.locator('h2')).toHaveText('用户输入')
    await node('model').click()
    const link = page.url()
    await detail.getByRole('button', { name: /模型返回/ }).click()
    await expect(page.locator('.op-detail')).toBeVisible()
    await page.goBack()
    await expect(page).toHaveURL(link)
    await expect(node('model')).toHaveAttribute('aria-pressed', 'true')
    await detail.getByRole('button', { name: /首个回复片段/ }).click()
    await page.getByRole('button', { name: '会话 APM' }).click()
    await expect(node('model')).toHaveAttribute('aria-pressed', 'true')
    await expect(detail).toContainText('总 Token105')
    await page.getByRole('button', { name: '外观与语言' }).click()
    await page.getByRole('radio', { name: '深色', exact: true }).check()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 320, height: 568 })
    await expect(page.locator('.apm h1')).toHaveText('Session APM')
    await expect(detail).toContainText('Total tokens')
    expect(await page.locator('.apm').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
      1,
    )
    expect(errors).toEqual([])
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('并行路由的会话 APM 只算一次生成，系统 APM 单列落选模型的用量', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const provider = express().use(express.json())
  let ready!: () => void
  const alternative = new Promise<void>((resolve) => {
    ready = resolve
  })
  const timeout = setTimeout(ready, 3000)
  provider.post('/v1/chat/completions', async (req, res) => {
    const primary = req.body.model === 'primary'
    if (primary) {
      await alternative
      await new Promise((resolve) => setTimeout(resolve, 175))
    }
    res.json({
      choices: [{ message: { content: primary ? '主路回复。' : '落选内容。' } }],
      usage: { prompt_tokens: 4, completion_tokens: primary ? 3 : 7, total_tokens: primary ? 7 : 11 },
    })
    if (!primary) ready()
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('本机测试服务不可用')
    const post = async (path: string, data: object) => {
      const response = await page.request.post(api + path, { data })
      expect(response.ok()).toBeTruthy()
      return response.json()
    }
    const model = (name: string) =>
      post('/models', {
        name,
        model: name,
        provider: 'openai',
        stream: false,
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      })
    const primary = await model('primary')
    const secondary = await model('secondary')
    const { agents } = await (await page.request.get(api + '/state')).json()
    await post('/agents', {
      ...agents[0],
      modelId: primary.id,
      modelRoute: { alternatives: [secondary.id], preferMs: 1800 },
    })
    const { id } = await post('/sessions', { agentId: agents[0].id })
    await post('/sessions/' + id + '/messages', { text: '您好' })
    await page.goto(prefix + '/studio#trace/' + id + '?view=apm')
    const row = page.locator('.apm-models tbody tr')
    await expect(row).toHaveCount(1)
    await expect(row.locator('td').nth(1)).toHaveText('primary')
    await expect(row.locator('td').nth(7)).toHaveText('7')
    await expect(page.locator('.apm-summary > div').last().locator('b')).toHaveText('18')
    await expect(page.locator('.apm-detail')).toContainText('候选未选中 · secondary')
    await expect(page.locator('.apm-detail')).toContainText('模型仲裁')
    await expect(page.locator('.apm')).not.toContainText('落选内容')
    await page.goto(prefix + '/studio#trace?tab=system')
    await expect(page.locator('.sap-call')).toHaveCount(2)
    const discard = page.locator('.sap-call[data-status="discarded"]')
    await expect(discard).toContainText('secondary')
    await expect(discard.locator('.sap-volume b')).toHaveText('11 Token')
    await expect(discard.locator('.sap-time b')).toHaveText('—')
    await expect(page.locator('.sap-times tbody tr').last().locator('td').first()).toHaveText('1')
    await page.getByRole('combobox', { name: '筛选调用结果' }).selectOption('discarded')
    await expect(page.locator('.sap-call')).toHaveCount(1)
    await expect(page.locator('.sap-stats > div').nth(1).locator('b')).toHaveText('—')
    expect(errors).toEqual([])
  } finally {
    clearTimeout(timeout)
    ready()
    server.closeAllConnections()
    server.close()
  }
})
