import { test, expect, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'

async function openDashboard(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const configured = await page.request.put(api + '/auth/dashboard', {
    data: {
      version: 0,
      range: 'day',
      metrics: ['completion', 'coverage', 'missed', 'active', 'tasks', 'latency'],
    },
  })
  expect(configured.ok()).toBeTruthy()
  const sessions = api + '/sessions'
  const { id } = await (
    await page.request.post(sessions, { data: { name: '售后咨询', agentId: 'mia' } })
  ).json()
  for (const text of ['帮我查询订单 SC20260519', '发票抬头怎么改', '发票抬头怎么改']) {
    expect((await page.request.post(sessions + '/' + id + '/messages', { data: { text } })).ok()).toBeTruthy()
  }
  const state = await (await page.request.get(api + '/state')).json()
  const inputs = state.sessions[0].messages.filter((m: { role: string }) => m.role === 'user')
  await page.goto(prefix + '/studio#overview')
  const range = page.getByLabel('时间范围', { exact: true }),
    source = page.getByLabel('数据来源', { exact: true }),
    agent = page.getByLabel('智能体筛选', { exact: true })
  await expect(range).toHaveValue('day')
  await source.selectOption('production')
  await agent.selectOption('mia')
  await range.selectOption('week')
  const check = async () => {
    await expect(range).toHaveValue('week', { timeout: 1600 })
    await expect(source).toHaveValue('production')
    await expect(agent).toHaveValue('mia')
  }
  return { id, check, inputs }
}

test('大盘按智能体过滤后下钻意图，重复原话精确定位，返回保留归因、搜索和原筛选', async ({ page }) => {
  const { check, id, inputs } = await openDashboard(page)
  const card = page.locator('[data-metric=missed]')
  await expect(card.locator('strong')).toHaveText('2')
  await card.click()
  await expect(page.locator('.ad-intent')).toHaveCount(2)
  await check()
  const reason = page.locator('.ad-causes button').first()
  await reason.click()
  const search = page.getByPlaceholder('搜索客户、意图或原话')
  await search.fill('发票抬头')
  const first = page.locator('.ad-intent').last()
  await first.locator('.ad-question').click()
  await expect(page.locator('.td-title h2')).toHaveText('轮次 2')
  await expect(page.locator('.tm-copy')).toHaveText('发票抬头怎么改')
  await page.keyboard.press('Escape')
  await expect(search).toHaveValue('发票抬头')
  await expect(reason).toHaveAttribute('aria-pressed', 'true')
  await check()
  await first.locator('.ad-person').click()
  await expect(page).toHaveURL(new RegExp('#sessions/' + id + '[?]message=' + inputs[1].id + '$'))
  await expect(page.locator('[data-match=true]')).toContainText('发票抬头怎么改')
  await page.goBack()
  await expect(search).toHaveValue('发票抬头')
  expect(await page.evaluate(() => JSON.stringify([history.state, location.href]))).not.toContain('发票抬头')
  await page.goBack()
  await expect(page.getByRole('button', { name: '自定义指标' })).toBeEnabled()
  await check()
  await page.locator('[data-metric=completion]').click()
  await expect(page.locator('.ad-tabs [aria-pressed=true]')).toHaveText('已完成')
  await expect(page.locator('.ad-intent')).toHaveCount(1)
  await check()
  await page.goBack()
  await page.locator('[data-metric=coverage]').click()
  await expect(page.locator('.ad-intent')).toHaveCount(3)
  await expect(page.locator('.ad-tabs [aria-pressed=true]')).toHaveText('全部')
})

test('空沙盒下钻不回退到无关客户或任务，清除大盘条件后才显示工作区记录', async ({ page }) => {
  const { id, inputs } = await openDashboard(page)
  const source = page.getByLabel('数据来源', { exact: true })
  await source.selectOption('sandbox')
  const clear = page.locator('.dm-scope button')
  for (const key of ['active', 'tasks', 'latency']) {
    await expect(source).toHaveValue('sandbox')
    const card = page.locator('[data-metric=' + key + ']')
    await card.click()
    await expect(page.locator('.dm-scope')).toContainText('近 7 天 · 仅沙盒')
    if (key === 'active') {
      await expect(page.locator('.session-item')).toHaveCount(0)
      await expect(page.locator('.transcript')).toHaveCount(0)
      await clear.click()
      await expect(page.locator('.session-item')).toHaveCount(1)
    } else if (key === 'tasks') {
      const rows = page.locator('.op-jobs.op-selectable')
      await expect(rows).toHaveCount(0)
      await expect(page.locator('.op-detail .op-link')).toHaveCount(0)
      await clear.click()
      await expect(rows).toHaveCount(1)
      await page.locator('.op-detail').getByRole('button', { name: '售后咨询' }).click()
      await expect(page).toHaveURL(new RegExp('#sessions/' + id + '[?]message=' + inputs[0].id + '$'))
      await expect(page.locator('.transcript [data-match] .bubble')).toContainText('SC20260519')
      await page.goBack()
      await expect(rows).toHaveCount(1)
    } else {
      await expect(page.locator('.sap-empty')).toBeVisible()
      await clear.click()
    }
    await expect(clear).toHaveCount(0)
    await page.goBack()
  }
})

test('服务质量、渠道和时段筛选直达参与统计的业务记录，回退保留图表选择', async ({ page }) => {
  const { check, id } = await openDashboard(page)
  const quality = (name: string) => page.locator('.ad-quality button').filter({ hasText: name })
  const scope = page.locator('.dm-scope')
  await quality('人工接待占比').click()
  await expect(scope).toContainText('人工接待占比 · 近 7 天')
  await expect(page.locator('.session-item')).toHaveCount(0)
  await page.goBack()
  await check()
  await quality('任务成功率').click()
  const row = page.locator('.op-jobs.op-selectable')
  await expect(row).toHaveCount(1)
  await expect(row).toContainText(id)
  await row.click()
  await expect(scope).toContainText('任务成功率 · 近 7 天')
  await page.goBack()
  await expect(scope).toContainText('任务成功率 · 近 7 天')
  await page.goBack()
  const channel = page.locator('.ad-legend button').first()
  await channel.click()
  const slot = page.locator('.ad-bars button').last()
  await slot.click()
  await page.locator('.ad-session').click()
  await expect(scope).toContainText('最近会话')
  await expect(page.locator('.session-item.selected')).toContainText('售后咨询')
  await expect(page.getByLabel('筛选渠道')).not.toHaveValue('')
  await page.goBack()
  await check()
  await expect(channel).toHaveAttribute('aria-pressed', 'true')
  await expect(slot).toHaveAttribute('aria-pressed', 'true')
})
