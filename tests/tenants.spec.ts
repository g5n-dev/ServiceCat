import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'

test('平台创建租户、复制两个入口、租户登录与访客咨询、重命名和启停', async ({ page, request, baseURL }) => {
  const slug = 'shop-' + randomUUID().slice(0, 8)
  const name = '云栈商城'
  const password = randomUUID()
  const dialog = page.getByRole('dialog')
  const submit = dialog.getByRole('button', { name: '创建租户' })
  const search = page.getByLabel('搜索租户')
  const row = page.locator('[data-slug="' + slug + '"]')
  // Keep the system clipboard untouched and assert the exact URLs supplied by the UI.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          document.body.dataset.copied = value
        },
      },
    })
  })
  await page.goto('/studio#tenants', { waitUntil: 'domcontentloaded' })
  const main = page.locator('[data-slug="default"]')
  await expect(main).toContainText('默认租户')
  await expect(main.getByRole('button', { name: '停用' })).toHaveCount(0)
  await expect(main.getByRole('button', { name: '重命名' })).toHaveCount(0)
  await expect(main.getByRole('link', { name: '工作台' })).toHaveAttribute('href', '/studio')
  await expect(main.getByRole('link', { name: '客户入口' })).toHaveAttribute('href', '/chat')
  await page.getByRole('button', { name: '新建租户' }).click()
  await dialog.getByLabel('租户名称').fill(name)
  await dialog.getByLabel('租户标识').fill('default')
  await submit.click()
  await expect(dialog.getByRole('alert')).toContainText('保留标识')
  await dialog.getByLabel('租户标识').fill('too-short-')
  await submit.click()
  await expect(dialog.getByRole('alert')).toContainText('不能以连字符结尾')
  await dialog.getByLabel('租户标识').fill(slug)
  await dialog.getByLabel('初始密码', { exact: true }).fill(password)
  await dialog.getByLabel('确认密码', { exact: true }).fill(password + 'x')
  await submit.click()
  await expect(dialog.getByRole('alert')).toContainText('两次输入')
  await dialog.getByLabel('确认密码', { exact: true }).fill(password)
  const created = page.waitForResponse(
    (r) => r.url().endsWith('/api/tenants') && r.request().method() === 'POST',
  )
  await submit.click()
  const payload = await (await created).json()
  expect(payload).toMatchObject({ slug, name, enabled: true, users: 1, sessions: 0 })
  expect(payload).not.toHaveProperty('password')
  await expect(row).toContainText(name)
  await expect(row).toContainText('已启用')
  for (const [label, suffix] of [
    ['工作台', '/studio'],
    ['客户入口', '/chat'],
  ]) {
    const path = '/t/' + slug + suffix
    await expect(row.getByRole('link', { name: label })).toHaveAttribute('href', path)
    await row.getByRole('button', { name: '复制' + label + '链接' }).click()
    await expect(page.locator('body')).toHaveAttribute('data-copied', baseURL + path)
  }
  const tenant = await page.context().newPage()
  const customer = await page.context().newPage()
  try {
    await tenant.goto('/t/' + slug + '/studio', { waitUntil: 'domcontentloaded' })
    await tenant.getByLabel('账户名', { exact: true }).fill('admin')
    await tenant.getByLabel('密码', { exact: true }).fill(password)
    await tenant.getByRole('button', { name: '登录', exact: true }).click()
    await expect(tenant.locator('.workspace')).toContainText(name)
    await expect(tenant.getByRole('button', { name: '租户管理' })).toHaveCount(0)
    await customer.goto('/t/' + slug + '/chat', { waitUntil: 'domcontentloaded' })
    await customer.getByRole('button', { name: '以访客身份咨询' }).click()
    await customer.getByLabel('输入消息').fill('你好')
    await customer.getByRole('button', { name: '发送', exact: true }).click()
    await expect(customer.locator('.portal-turn.assistant')).toBeVisible()
    await expect
      .poll(async () => {
        const all = await (await request.get('/api/tenants')).json()
        return all.find((t: { slug: string }) => t.slug === slug)?.sessions
      })
      .toBe(1)
  } finally {
    await tenant.close()
    await customer.close()
  }
  await page.getByRole('button', { name: '刷新租户' }).click()
  await expect(row.locator('.tn-number').last()).toContainText('1')
  await search.fill(slug)
  await expect(main).toHaveCount(0)
  await row.getByRole('button', { name: '重命名' }).click()
  await dialog.getByLabel('租户名称').fill(name + ' · 华东')
  await dialog.getByRole('button', { name: '保存名称' }).click()
  await expect(row).toContainText(name + ' · 华东')
  await row.getByRole('button', { name: '停用' }).click()
  await dialog.getByRole('button', { name: '确认停用租户' }).click()
  await expect(row).toContainText('已停用')
  await expect(row.getByRole('link')).toHaveCount(0)
  await page
    .getByRole('group', { name: '租户状态' })
    .getByRole('button', { name: /已停用/ })
    .click()
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: '启用' }).click()
  await dialog.getByRole('button', { name: '确认启用租户' }).click()
  await expect(row).toContainText('已启用')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(row).toContainText(name + ' · 华东')
  await expect(row.locator('.tn-number').last()).toContainText('1')
  await search.fill('无匹配-' + slug)
  await expect(page.getByText('未找到匹配的租户')).toBeVisible()
  await page.getByRole('button', { name: '清除筛选' }).click()
  await expect(main).toBeVisible()
})

test('手机租户管理 · 长名称和入口不溢出，深色模式下可编辑', async ({ page, request, baseURL }) => {
  const slug = 'tenant-' + randomUUID().replaceAll('-', '').slice(0, 25)
  const name = '华东服务中心'.repeat(8)
  const creation = await request.post('/api/tenants', { data: { slug, name, password: randomUUID() } })
  expect(creation.ok()).toBeTruthy()
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/studio#tenants', { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: '切换主题' }).click()
  const tenant = page.locator('[data-slug="' + slug + '"]')
  await expect(tenant).toContainText(name)
  const fits = async () =>
    page
      .locator('.tn-page, .tn-list, .tn-row, dialog[open]')
      .evaluateAll((elements) => elements.every((element) => element.scrollWidth <= element.clientWidth + 1))
  for (const width of [1024, 768, 320, 390]) {
    await page.setViewportSize({ width, height: 844 })
    expect(await fits(), `租户列表不适配 ${width}px`).toBeTruthy()
  }
  const dialog = page.getByRole('dialog')
  await tenant.getByRole('button', { name: '复制工作台链接' }).click()
  const manualCopy = dialog.getByRole('textbox')
  await expect(manualCopy).toHaveValue(baseURL + '/t/' + slug + '/studio')
  await expect(manualCopy).toHaveAttribute('readonly')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '新建租户' }).click()
  const linkSlug = 'test-' + randomUUID().replaceAll('-', '').slice(0, 27)
  await dialog.getByLabel('租户标识').fill(linkSlug)
  await expect(dialog).toContainText('/t/' + linkSlug + '/studio')
  await expect(dialog).toContainText('/t/' + linkSlug + '/chat')
  expect(await fits()).toBeTruthy()
  await dialog.getByRole('button', { name: '取消' }).click()
  await tenant.getByRole('button', { name: '重命名' }).click()
  await expect(dialog).toBeVisible()
  expect(await fits()).toBeTruthy()
  await dialog.getByLabel('租户名称').fill('移动端租户')
  await dialog.getByRole('button', { name: '保存名称' }).click()
  await expect(tenant).toContainText('移动端租户')
})
