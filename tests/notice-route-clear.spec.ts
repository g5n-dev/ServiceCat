import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'

test('切换路由后上一上下文的提示立即退役，不再停留到超时', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio?ref=private#executions')
  await page.waitForSelector('aside, nav, header', { timeout: 10000 })
  const notice = page.locator('.notice')

  // Emit a notice the same way the application does after an action.
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('notice', { detail: { text: '操作已提交', error: false } })),
  )
  await expect(notice).toBeVisible()
  await expect(notice).toContainText('操作已提交')

  // Switching context (e.g. moving to another approval task) retires the
  // previous context's notice immediately rather than waiting the full
  // 3.4 s auto-dismiss window.
  await page.evaluate(() => {
    location.hash = 'sessions'
  })
  await expect(notice).toBeHidden({ timeout: 1000 })

  // A notice emitted after the navigation is still shown normally.
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('notice', { detail: { text: '新任务提示', error: false } })),
  )
  await expect(notice).toBeVisible()
  await expect(notice).toContainText('新任务提示')
})
