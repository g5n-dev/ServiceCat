import { expect, test } from '@playwright/test'
import { branchFixture } from './branchFixture'

test('真实多层分叉按父链显示，滑动只比较分叉后各轮，切换节点无写入', async ({ page }) => {
  const { prefix, a, b, c } = await branchFixture(page)
  await page.goto(prefix + '/studio#sessions/' + a)
  await page.getByRole('button', { name: '会话操作' }).click()
  const writes: string[] = []
  page.on('request', (r) => {
    if (r.method() !== 'GET') writes.push(r.url())
  })
  await page.getByRole('button', { name: '分支对比' }).click()
  const dialog = page.getByRole('dialog', { name: '分支对比' })
  await expect(dialog).toBeVisible()
  const branches = dialog.locator('.branch-child button')
  await expect(branches).toHaveCount(2)
  await expect(dialog).not.toContainText('无关的会话')
  await expect(dialog.locator('blockquote')).toHaveText('你好')
  await expect(dialog.locator('.branch-diff')).toContainText('查订单 SC20260519')
  await expect(dialog.locator('.branch-diff')).toContainText('营业时间')
  await expect(dialog.locator('.branch-pair').first()).toHaveAttribute('data-different', 'true')
  await dialog.getByRole('slider').press('End')
  await expect(dialog.getByRole('tooltip')).toHaveText(/^轮次 \d+$/)
  await expect(dialog.locator('.branch-diff')).toContainText('父会话结尾')
  await branches.nth(1).click()
  await expect(dialog.locator('blockquote')).toHaveText('营业时间')
  await expect(dialog.locator('.branch-diff')).toContainText('修改地址')
  await page.setViewportSize({ width: 360, height: 740 })
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await dialog.getByRole('button', { name: '完整对比' }).click()
  await expect(page.locator('.scmp-col')).toHaveCount(2)
  await expect(page).toHaveURL(
    prefix + '/studio#sessions/' + encodeURIComponent(b + ',' + c) + '?tab=compare',
  )
  await page.getByRole('button', { name: '分支对比' }).click()
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('blockquote')).toHaveText('营业时间')
  await expect(dialog.locator('.branch-diff')).toContainText('修改地址')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([])
})
