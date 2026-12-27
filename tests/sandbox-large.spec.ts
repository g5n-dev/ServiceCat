import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

test('接近 8 MiB 的沙盒报告可翻页、跨页筛选并按需查看全文，超限或配置变更不留旧结果', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const add = async (n: number) => {
    const data = {
      id: 'large-' + n,
      agentId: 'mia',
      expected: n % 10 ? 'unknown' : 'order.query',
      text: '第' + n + '项 你喜欢什么颜色',
    }
    const response = await page.request.post(api + '/evaluations', { data })
    expect(response.ok()).toBeTruthy()
  }
  // Use the actual UTF-8 wire limit. The last row is deliberately outside the
  // initial page and fails its expected route even though the mock succeeds.
  for (let i = 0; i < 360; i += 10) {
    await Promise.all(Array.from({ length: 9 }, (_, j) => add(i + j + 1)))
    await add(i + 10)
  }
  const before = await state()
  const total = before.evaluations.length
  const modal = page.getByRole('dialog')
  const rows = modal.getByRole('article')
  const button = (name: string) => modal.getByRole('button', { name, exact: true })
  const fits = async () =>
    expect(await modal.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.goto(prefix + '/studio#evaluations?tab=sandbox')
  const model = modal.getByLabel('模拟模型回复')
  const mock = '答'.repeat(7500) + '完'
  await model.fill(mock)
  const pending = page.waitForResponse((r) => r.url().endsWith(api + '/evaluations/run'))
  await button('运行沙盒评估').click()
  const response = await pending
  expect(response.ok()).toBeTruthy()
  const bytes = (await response.body()).length
  expect(bytes).toBeGreaterThan(8_000_000)
  expect(bytes).toBeLessThanOrEqual(8 * 1024 * 1024)
  await expect(rows).toHaveCount(20)
  await expect(rows.locator('pre')).toHaveCount(0)
  const nav = modal.getByRole('navigation', { name: '沙盒结果分页' })
  const jump = nav.getByRole('spinbutton', { name: '结果页码' })
  await expect(nav.getByRole('status')).toHaveText('1–20 / ' + total)
  await expect(button('上一页')).toBeDisabled()
  await button('下一页').press('Enter')
  await expect(button('下一页')).toBeFocused()
  await expect(nav.getByRole('status')).toHaveText('21–40 / ' + total)
  await button('上一页').press('Enter')
  await expect(nav.getByRole('status')).toHaveText('1–20 / ' + total)
  await jump.fill(String(Math.ceil(total / 20)))
  await jump.press('Enter')
  await expect(button('下一页')).toBeDisabled()
  await expect(rows.last()).toContainText('第360项')
  await page.setViewportSize({ width: 320, height: 720 })
  await fits()
  const search = modal.getByRole('searchbox', { name: '筛选沙盒结果' })
  await search.fill('LARGE-')
  await modal.getByLabel('仅看未通过').check()
  await expect(nav.getByRole('status')).toHaveText('1–20 / 36')
  await modal.evaluate((el) => (el.scrollTop = el.scrollHeight))
  await expect(button('下一页')).toBeInViewport()
  await button('下一页').click()
  await expect.poll(() => modal.evaluate((el) => el.scrollTop)).toBe(0)
  await expect(rows).toHaveCount(16)
  await search.fill('第360项')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('未通过')
  await button('展开模拟返回').press('Space')
  await expect(rows.locator('pre')).toHaveText(mock)
  await fits()
  await button('收起模拟返回').press('Enter')
  await expect(rows.locator('pre')).toHaveCount(0)
  await search.fill('第359项')
  await expect(rows).toHaveCount(0)
  await button('重置筛选').click()
  await expect(search).toBeFocused()
  await expect(search).toHaveValue('')
  await expect(nav.getByRole('status')).toHaveText('1–20 / ' + total)
  await expect(rows.locator('pre')).toHaveCount(0)
  await button('返回配置').click()
  await expect(model).toHaveValue(mock)
  await button('关闭').click()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByRole('button', { name: '外观与语言', exact: true }).click()
  await page.getByRole('radio', { name: 'English' }).check()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Sandbox evaluation', exact: true }).click()
  await page.setViewportSize({ width: 320, height: 720 })
  const reply = modal.getByLabel('Mock model response')
  await reply.fill('答'.repeat(8000))
  await button('Run sandbox evaluation').click()
  await expect(modal.getByRole('alert')).toContainText('8 MiB')
  await expect(rows).toHaveCount(0)
  await reply.fill('short reply')
  await button('Run sandbox evaluation').click()
  await expect(modal.getByRole('navigation', { name: 'Sandbox result pages' })).toBeVisible()
  await modal.getByRole('searchbox', { name: 'Filter sandbox results' }).fill('large-360')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('short reply')
  await fits()
  expect((await state()).evaluations).toEqual(before.evaluations)
  await add(361)
  await expect(modal).toContainText('Settings or test cases changed')
  await expect(rows).toHaveCount(0)
  await expect(reply).toHaveValue('short reply')
})
