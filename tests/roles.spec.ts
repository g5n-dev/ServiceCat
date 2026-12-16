import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'

test('企业管理员调整运营角色，员工实时退出，权限交接后仅剩的管理员受保护', async ({
  page,
  browser,
  request,
  baseURL,
}) => {
  const slug = 'role-' + randomUUID().slice(0, 8)
  const password = randomUUID()
  const workspace = '/t/' + slug
  const created = await request.post('/api/tenants', { data: { name: '棠花客服', slug, password } })
  expect(created.status()).toBe(201)
  async function login(tab: Page, name: string, secret: string) {
    await tab.getByLabel('账户名', { exact: true }).fill(name)
    await tab.getByLabel('密码', { exact: true }).fill(secret)
    await tab.getByRole('button', { name: '登录', exact: true }).click()
    await expect(tab.locator('.workspace')).toContainText('棠花客服')
  }
  await page.goto(workspace + '/studio#settings', { waitUntil: 'domcontentloaded' })
  await login(page, 'admin', password)
  const self = page.locator('.ad-account').filter({ hasText: '当前登录' })
  await expect(self.getByRole('button', { name: '调整角色' })).toBeDisabled()
  await expect(self.getByRole('button', { name: '停用' })).toBeDisabled()
  await expect(self).toContainText('至少保留一位已启用的管理员')
  const dialog = page.getByRole('dialog')
  const employee = '运营同事'
  const secret = randomUUID()
  await page.getByRole('button', { name: '新建账户' }).click()
  await dialog.getByLabel('账户名').fill(employee)
  await dialog.getByLabel('角色').selectOption('operator')
  await dialog.getByLabel('新密码').fill(secret)
  await dialog.getByLabel('确认密码').fill(secret)
  await dialog.getByRole('button', { name: '确认新建账户' }).click()
  const row = page.locator('.ad-account').filter({ hasText: employee })
  await expect(row).toContainText('已启用')
  const context = await browser.newContext({ baseURL })
  try {
    const staff = await context.newPage()
    await staff.goto(workspace + '/studio', { waitUntil: 'domcontentloaded' })
    await login(staff, employee, secret)
    await expect(staff.getByRole('button', { name: '系统设置', exact: true })).toHaveCount(0)
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await row.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBeTruthy()
    await row.getByRole('button', { name: '调整角色' }).click()
    await expect(dialog.getByRole('option', { name: '客户' })).toHaveCount(0)
    const save = dialog.getByRole('button', { name: '确认调整角色' })
    await expect(save).toBeDisabled()
    await dialog.getByLabel('角色').selectOption('admin')
    await expect(dialog).toContainText('所有设备')
    await save.click()
    await expect(staff.getByLabel('账户名', { exact: true })).toBeVisible()
    await expect(row).toContainText('管理员')
    await login(staff, employee, secret)
    await expect(staff.getByRole('button', { name: '系统设置', exact: true })).toBeVisible()
    await self.getByRole('button', { name: '调整角色' }).click()
    await dialog.getByLabel('角色').selectOption('agent')
    await expect(dialog).toContainText('失去管理员权限')
    await save.click()
    await expect(page.getByLabel('账户名', { exact: true })).toBeVisible()
    await staff.goto(workspace + '/studio#settings', { waitUntil: 'domcontentloaded' })
    const last = staff.locator('.ad-account').filter({ hasText: '当前登录' })
    await expect(last.getByRole('button', { name: '调整角色' })).toBeDisabled()
    await expect(last.getByRole('button', { name: '停用' })).toBeDisabled()
  } finally {
    await context.close()
  }
})
