import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'

async function editor(page: Page, prefix: string) {
  await page.goto(prefix + '/studio#overview')
  const open = page.getByRole('button', { name: '自定义指标' })
  const period = page.getByLabel('时间范围', { exact: true })
  const modal = page.getByRole('dialog', { name: '个人大盘预览' })
  const defaultPeriod = modal.getByLabel('默认时间范围')
  const save = modal.getByRole('button', { name: '保存个人大盘' })
  await expect(open).toBeEnabled()
  return { open, period, modal, defaultPeriod, save }
}

test('仅修改大盘指标不会把本次筛选写入个人默认时间，也不重置当前筛选', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const { open, period, modal, defaultPeriod, save } = await editor(page, prefix)
  await period.selectOption('month')
  await open.click()
  await expect(defaultPeriod).toHaveValue('hour')
  await modal.getByRole('button', { name: '移除 待审批任务' }).click()
  await save.click()
  await expect(modal).toHaveCount(0)
  await expect(period).toHaveValue('month')
  await page.reload()
  await expect(open).toBeEnabled()
  await expect(period).toHaveValue('hour')
  await expect(page.locator('[data-metric]')).toHaveCount(5)
  await expect(page.locator('[data-metric=waiting]')).toHaveCount(0)
})

test('另一窗口已保存，退出冲突预览再编辑会读到新版本，仍可正常提交', async ({ page, context }) => {
  const { prefix } = await newWorkspace(page)
  const { open, modal, defaultPeriod, save } = await editor(page, prefix)
  await open.click()
  await defaultPeriod.selectOption('month')
  const other = await context.newPage()
  const second = await editor(other, prefix)
  await second.open.click()
  await second.defaultPeriod.selectOption('week')
  await second.modal.getByRole('button', { name: '移除 活跃会话' }).click()
  await second.save.click()
  await expect(second.modal).toHaveCount(0)
  await other.close()

  await save.click()
  await expect(modal.getByRole('alert')).toBeVisible()
  await expect(save).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  await open.click()
  await expect(defaultPeriod).toHaveValue('week')
  await expect(modal.locator('[data-preview=active]')).toHaveCount(0)
  await defaultPeriod.selectOption('day')
  await save.click()
  await expect(modal).toHaveCount(0)
  const current = await (await page.request.get(prefix + '/api/auth/dashboard')).json()
  expect(current).toMatchObject({ version: 2, range: 'day' })
  expect(current.metrics).not.toContain('active')
})

test('冲突重载失败保留草稿并阻止覆盖，重试成功后才替换为最新布局', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const path = prefix + '/api/auth/dashboard'
  const { open, period, modal, defaultPeriod, save } = await editor(page, prefix)
  await open.click()
  await defaultPeriod.selectOption('month')
  await modal.getByRole('button', { name: '移除 待审批任务' }).click()
  const concurrent = await page.request.put(path, {
    data: { version: 0, range: 'week', metrics: ['active'] },
  })
  expect(concurrent.ok()).toBe(true)
  await save.click()
  const reload = modal.getByRole('button', { name: '重新加载' })
  await expect(reload).toBeVisible()
  await page.route('**' + path + '**', (route) => route.abort(), { times: 1 })
  await reload.click()
  await expect(modal.getByRole('alert')).toContainText('连接中断')
  await expect(defaultPeriod).toHaveValue('month')
  await expect(modal.locator('[data-preview]')).toHaveCount(5)
  await expect(save).toBeDisabled()
  await reload.click()
  await expect(modal).toHaveCount(0)
  await expect(period).toHaveValue('week')
  await expect(page.locator('[data-metric]')).toHaveCount(1)
  await expect(page.locator('[data-metric=active]')).toBeVisible()
  expect((await (await page.request.get(path)).json()).version).toBe(1)
})

test('历史前进后退只恢复当前访问的草稿，其他窗口已改动时不允许用旧草稿提交', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const { open, modal, defaultPeriod, save } = await editor(page, prefix)
  await page.locator('[data-metric=active]').click()
  await expect(page).toHaveURL(/#sessions/)
  await page.goBack()
  await open.click()
  await defaultPeriod.selectOption('month')
  await modal.getByRole('button', { name: '移除 活跃会话' }).click()
  await page.goForward()
  await expect(page).toHaveURL(/#sessions/)
  await expect(modal).toHaveCount(0)
  const path = prefix + '/api/auth/dashboard'
  const response = await page.request.put(path, { data: { version: 0, range: 'week', metrics: ['active'] } })
  expect(response.ok()).toBe(true)
  await page.goBack()
  await expect(defaultPeriod).toHaveValue('month')
  await expect(modal.locator('[data-preview]')).toHaveCount(5)
  await expect(modal.getByRole('alert')).toContainText('配置已在其他位置更新')
  await expect(save).toBeDisabled()
  expect(await page.evaluate(() => JSON.stringify([location.href, history.state]))).not.toContain('month')
  await modal.getByRole('button', { name: '取消' }).click()
  await open.click()
  await expect(defaultPeriod).toHaveValue('week')
  await expect(modal.locator('[data-preview]')).toHaveCount(1)
  expect((await (await page.request.get(path)).json()).version).toBe(1)
})

test('保存连接中断后草稿可继续编辑并重试，迟到的写入回包不会重复提交', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const { open, modal, defaultPeriod, save } = await editor(page, prefix)
  const path = prefix + '/api/auth/dashboard'
  await open.click()
  await defaultPeriod.selectOption('day')
  await page.route('**' + path + '**', (route) => route.abort(), { times: 1 })
  await save.click()
  await expect(modal.getByRole('alert')).toContainText('连接中断')
  await expect(defaultPeriod).toHaveValue('day')
  await defaultPeriod.selectOption('week')
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  await page.route(
    '**' + path + '**',
    async (route) => {
      const response = await route.fetch()
      await held
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  try {
    await save.click()
    await expect(modal.getByRole('button', { name: '保存中…' })).toBeDisabled()
    await expect(defaultPeriod).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(modal).toBeVisible()
  } finally {
    release()
  }
  await expect(modal).toHaveCount(0)
  await page.reload()
  await expect(open).toBeEnabled()
  await expect(page.getByLabel('时间范围', { exact: true })).toHaveValue('week')
  expect((await (await page.request.get(path)).json()).version).toBe(1)
})

test('另一窗口切换了同角色账号，即使版本相同也不能把原草稿写入新账号', async ({ page, context }) => {
  const { prefix } = await newWorkspace(page)
  const auth = prefix + '/api/auth'
  const account = { name: '另一位管理员', password: randomUUID(), role: 'admin' }
  expect((await page.request.post(auth + '/users', { data: account })).status()).toBe(201)
  const { open, modal, defaultPeriod, save } = await editor(page, prefix)
  await open.click()
  await defaultPeriod.selectOption('month')
  const second = await context.newPage()
  const login = await second.request.post(auth + '/login', {
    data: { name: account.name, password: account.password },
  })
  expect(login.ok()).toBe(true)
  await second.close()
  await save.click()
  await expect(modal.getByRole('alert')).toContainText('登录账号或角色已变更')
  await expect(save).toBeDisabled()
  await modal.getByRole('button', { name: '刷新页面' }).click()
  await expect(open).toBeEnabled()
  await open.click()
  await expect(defaultPeriod).toHaveValue('hour')
  expect((await (await page.request.get(auth + '/dashboard')).json()).version).toBe(0)
})

test('个人大盘移除所有指标时提示如何恢复，重新添加一项后可以保存', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const { open, modal, save } = await editor(page, prefix)
  await open.click()
  const remove = modal.getByRole('button', { name: /^移除 / })
  for (let index = 0; index < 6; index++) await remove.first().click()
  await expect(modal.getByRole('status')).toContainText('请至少选择一个指标')
  await expect(save).toBeDisabled()
  await modal.getByRole('button', { name: '活跃会话', exact: true }).click()
  await save.click()
  await expect(modal).toHaveCount(0)
  await page.reload()
  await expect(open).toBeEnabled()
  await expect(page.locator('[data-metric]')).toHaveCount(1)
  await expect(page.locator('[data-metric=active]')).toBeVisible()
})
