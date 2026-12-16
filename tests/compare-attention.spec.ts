import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'

async function workspace(page: Page) {
  const slug = 'review-' + randomUUID().slice(0, 8)
  const root = '/t/' + slug
  const password = randomUUID()
  const created = await page.request.post('/api/tenants', { data: { slug, name: '会话质检', password } })
  expect(created.ok()).toBeTruthy()
  const post = async (path: string, data: object) => {
    const response = await page.request.post(root + '/api' + path, { data })
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  await post('/auth/login', { name: 'admin', password })
  const ids: string[] = []
  async function create(name: string, prompts: string[]) {
    const { id } = await post('/sessions', { name, agentId: 'mia' })
    ids.push(id)
    for (const text of prompts) await post('/sessions/' + id + '/messages', { text })
  }
  const view = () =>
    page.goto(root + '/studio#sessions/' + encodeURIComponent(ids.join(',')) + '?tab=compare')
  const panel = page.locator('.scmp-page')
  const assign = panel.getByRole('button', { name: '分发评测', exact: true })
  const rows = panel.locator('.scmp-turn')
  return { create, view, assign, rows, panel }
}

test('内容一致也标明问题列，差异与需关注互斥，分发包含整行且跳过缺轮', async ({ page }) => {
  const { create, view, assign, rows, panel } = await workspace(page)
  await create('许宁', ['查一下昨天的订单', '发票怎么开', '营业时间'])
  await create('周明远', ['帮我查物流', '发票怎么开', '运费'])
  await create('顾雨晴', ['查一下昨天的订单', '发票怎么开'])
  await page.setViewportSize({ width: 1366, height: 640 })
  await view()
  const issues = panel.getByRole('checkbox', { name: '需关注', exact: true })
  const diff = panel.getByRole('checkbox', { name: '只看差异', exact: true })
  const search = panel.getByLabel('搜索对比内容')
  await expect(rows).toHaveCount(3)
  await expect(rows.nth(1).locator('.scmp-bar')).toContainText('内容一致')
  await expect(rows.nth(1).locator('.scmp-alerts')).toContainText('A / B / C 未匹配')
  await expect(rows.nth(1).locator('.scmp-alerts')).toBeInViewport({ ratio: 1 })
  await expect(rows.nth(1).locator('[data-problem]')).toHaveCount(3)
  await expect(assign).toContainText('8')
  await diff.check()
  await expect(rows).toHaveCount(2)
  await expect(assign).toContainText('5')
  await issues.check()
  await expect(diff).not.toBeChecked()
  await search.fill('发票')
  await expect(rows).toHaveCount(1)
  await expect(assign).toContainText('3')
  await assign.click()
  const dialog = page.getByRole('dialog', { name: '分发评测' })
  const choices = dialog.locator('.dsp-list').first()
  await expect(choices.locator('input:checked')).toHaveCount(3)
  await expect(choices.locator('label')).toContainText(['许宁', '周明远', '顾雨晴'])
  await page.keyboard.press('Escape')
  await diff.check()
  await expect(issues).not.toBeChecked()
  await expect(assign).toBeDisabled()
  await search.fill('运费')
  await expect(assign).toContainText('2')
  await assign.click()
  await expect(choices.locator('label')).toContainText(['营业时间', '运费'])
})

test('对比只渲染首批行时，分发仍包含后续轮次且不超过初始选择上限', async ({ page }) => {
  const { create, view, assign, rows } = await workspace(page)
  await create(
    '钱悦',
    Array.from({ length: 51 }, (_, i) => '发票问题第' + (i + 1) + '次'),
  )
  await create('白露', ['发票问题第1次'])
  await view()
  await expect(rows).toHaveCount(50)
  await expect(assign).toContainText('52')
  await assign.click()
  const dialog = page.getByRole('dialog', { name: '分发评测' })
  const choices = dialog.locator('.dsp-list').first()
  await expect(choices.locator('input:checked')).toHaveCount(50)
  await expect(choices).toContainText('发票问题第51次')
})
