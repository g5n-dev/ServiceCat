import { once } from 'node:events'
import { createServer } from 'node:http'
import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'

test('编排面板按轮筛选，详情给出时点、来源、中断理由和空输出兜底', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  let calls = 0,
    ready!: () => void
  const pending = new Promise<void>((resolve) => {
    ready = resolve
  })
  const provider = createServer((req, res) => {
    req.resume()
    if (++calls === 1) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '您好，' } }] }) + '\n\n')
      ready()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({
        choices: [
          { message: { role: 'assistant', content: calls === 2 ? '' : '您好。' }, finish_reason: 'stop' },
        ],
      }),
    )
  }).listen(0, '127.0.0.1')
  try {
    await once(provider, 'listening')
    const address = provider.address()
    if (!address || typeof address === 'string') throw Error('缺少本地模型服务地址')
    const configured = await page.request.post(api + '/models', {
      data: {
        kind: 'chat',
        provider: 'openai',
        model: 'control',
        name: 'control',
        active: true,
        stream: true,
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      },
    })
    expect(configured.status()).toBe(201)
    const { id } = await (await page.request.post(api + '/sessions', { data: { agentId: 'mia' } })).json()
    const send = (text: string) =>
      page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })
    const first = send('如何激活星云徽章')
    await Promise.race([
      pending,
      first.then(() => {
        throw Error('回复提前结束')
      }),
    ])
    expect((await send('嗯嗯')).ok()).toBeTruthy()
    expect((await page.request.post(api + '/sessions/' + id + '/interrupt', { data: {} })).ok()).toBeTruthy()
    expect((await first).ok()).toBeTruthy()
    expect((await send('如何使用星云徽章')).ok()).toBeTruthy()
    expect((await send('如何展示星云徽章')).ok()).toBeTruthy()
    await page.goto(prefix + '/studio#quality?tab=metrics')
    await page.getByRole('button', { name: '话轮编排', exact: true }).click()
    const summaries = page.locator('.tm-summary')
    for (const code of ['Yield', 'Interrupt', 'None', 'No response']) {
      await expect(summaries.locator('button').filter({ hasText: code }).locator('strong')).toHaveText('1')
    }
    const filter = summaries.locator('button').filter({ hasText: 'No response' })
    await filter.click()
    const rows = page.locator('.tm-item')
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText('如何使用星云徽章')
    await rows.click()
    const panel = page.getByRole('region', { name: '话轮编排' })
    await expect(panel).toContainText('模型完成但未返回文本')
    await expect(panel).toContainText('本地规则已提交兜底回复')
    await expect(panel.locator('time')).toContainText(/\+\d+ ms/)
    await page.keyboard.press('Escape')
    await filter.click()
    await summaries.locator('button').filter({ hasText: 'Interrupt' }).click()
    await rows.click()
    await expect(panel).toContainText('收到显式打断请求')
    await expect(panel).toContainText('对话引擎')
    await page.setViewportSize({ width: 360, height: 740 })
    expect(await panel.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
    await page.keyboard.press('Escape')
    expect(await summaries.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
  } finally {
    provider.closeAllConnections()
    provider.close()
  }
})
