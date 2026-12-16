import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { State } from '../shared'

test('轮次观测从原话下钻并定位、复制地址重开、收录 Badcase、回到筛选', async ({ page, request }) => {
  const name = '轮次' + randomUUID().slice(0, 7)
  const s = await (await request.post('/api/sessions', { data: { agentId: 'mia', name } })).json()
  const path = '/api/sessions/' + s.id
  const first = '查询订单 SC20260519'
  try {
    for (const text of [first, '查昨天的物流'])
      expect((await request.post(path + '/messages', { data: { text } })).ok()).toBeTruthy()
    const state: State = await (await request.get('/api/state')).json()
    const session = state.sessions.find((x) => x.id === s.id)!
    const msg = session.messages[0]
    await page.goto('/studio#quality?tab=metrics')
    const search = page.getByLabel('搜索轮次')
    await search.fill(name)
    const rows = page.locator('.tm-item')
    await expect(rows).toHaveCount(2)
    await rows.filter({ hasText: first }).click()
    const modal = page.getByRole('dialog')
    await expect(modal.locator('.tm-copy')).toHaveText(first)
    await expect(modal).not.toContainText('查昨天的物流')
    await expect(modal).toContainText('策略版本')
    await expect(modal).toContainText('任务完成')
    await expect(page).toHaveURL(new RegExp('#quality/' + msg.id + '[?]tab=metrics'))
    await modal.locator('.tm-step').filter({ hasText: '任务完成' }).click()
    await expect(page.locator('.op-detail')).toContainText('任务完成')
    await page.goBack()
    await modal.getByRole('button', { name: '定位原话' }).click()
    await expect(page.locator('.transcript [data-match]')).toContainText(first)
    await page.goBack()
    await modal.getByRole('button', { name: '收录 Badcase' }).click()
    await expect(modal.locator('.bc-origin')).toContainText(first)
    await page.goBack()
    await modal.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(search).toHaveValue(name)
    await rows.first().click()
    await page.setViewportSize({ width: 320, height: 700 })
    await page.reload()
    await expect(modal.locator('.tm-copy')).toHaveText('查昨天的物流')
    expect(await modal.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await page.keyboard.press('Escape')
    await expect(modal).not.toBeVisible()
    expect(
      await page.locator('.tm-page').evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1)
  } finally {
    await request.post(path + '/end', { data: {} })
  }
})
