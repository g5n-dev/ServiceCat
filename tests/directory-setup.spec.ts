import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'
test('用用户管理搜索直达企业目录，专属地址与只读验证，停用后旧令牌不可重用', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#overview')
  await page.locator('.content h1').first().waitFor()
  await page.keyboard.press('Control+k')
  const search = page.locator('.command input')
  await search.fill('用户管理')
  await search.press('Enter')
  await expect(page).toHaveURL(prefix + '/studio#settings?tab=accounts')
  const open = page.getByRole('button', { name: '企业目录接入' })
  await open.click()
  const panel = page.getByRole('dialog', { name: '企业目录接入' })
  const base = prefix + '/api/scim/v2'
  await expect(panel.getByLabel('租户地址')).toHaveValue(new URL(base, page.url()).href)
  await panel.getByRole('button', { name: '启用并生成令牌' }).click()
  const field = panel.getByLabel('目录令牌')
  await expect(field).toHaveAttribute('type', 'password')
  const token = await field.inputValue()
  expect(token.length).toBeGreaterThan(30)
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/scim+json' }
  await panel.getByRole('button', { name: '只读验证连接' }).click()
  await expect(panel.getByRole('status')).toContainText('本机只读验证通过')
  const result = await page.request.post(base + '/Users', {
    headers,
    data: {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      externalId: 'emp-28',
      userName: 'support-28',
      displayName: '叶晓',
      active: true,
    },
  })
  expect(result.status()).toBe(201)
  await panel.getByRole('button', { name: '返回账户列表' }).click()
  const account = page.locator('.ad-account').filter({ hasText: 'support-28' })
  await expect(account).toContainText('叶晓')
  await expect(account).toContainText('坐席')
  await expect(account.getByRole('button', { name: '调整角色' })).toHaveCount(0)
  await expect(account.getByRole('button', { name: '停用' })).toHaveCount(0)
  await page.setViewportSize({ width: 360, height: 610 })
  await open.click()
  await expect(panel.getByText('同步已启用')).toBeVisible()
  await expect(field).toHaveCount(0)
  expect(await panel.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
  page.once('dialog', (d) => d.accept())
  await panel.getByRole('button', { name: '停止同步' }).click()
  await expect(panel.getByRole('status')).toHaveText('同步已停止')
  expect((await page.request.get(base + '/Users', { headers })).ok()).toBe(false)
})
