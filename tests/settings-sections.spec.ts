import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

async function settings(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const read = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const path = prefix + '/studio#settings'
  const main = page.getByRole('main')
  const button = (name: string) => main.getByRole('button', { name, exact: true })
  const go = async (section: string) => {
    await page.goto(path + (section ? '?tab=' + section : ''))
    await expect(main.locator('.ad-settings-' + (section || 'overview'))).toBeVisible()
  }
  return { api, read, main, button, go, path }
}

test('工作空间独立配置，返回恢复未保存输入，仅提交改动的字段', async ({ page }) => {
  const { api, read, main, button, go } = await settings(page)
  const marker = '草稿-' + randomUUID()
  const writes: unknown[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith(api + '/settings')) writes.push(r.postDataJSON())
  })
  await go('workspace')
  await expect(main.locator('h1')).toHaveText('工作空间配置')
  await expect(main.locator('.account-manager,.ad-audit')).toHaveCount(0)
  const field = main.getByLabel('工作空间名称')
  const keep = main.getByLabel('事件留存天数')
  const operator = main.getByLabel('操作员名称')
  const original = await operator.inputValue()
  await operator.fill('暂时输入的名称')
  await operator.fill(original)
  const before = await keep.inputValue()
  await keep.clear()
  await expect(keep).toHaveValue('')
  await expect(button('保存设置')).toBeDisabled()
  await keep.fill(before)
  await field.fill(marker)
  await button('返回设置总览').click()
  await expect(main.locator('h1')).toHaveText('系统设置')
  await expect(button('新建账户')).toBeEnabled()
  await expect(field).not.toHaveValue(marker)
  await expect(button('工作区追踪')).toBeVisible()
  expect((await page.request.post(api + '/settings', { data: { operator: '另一个名称' } })).ok()).toBeTruthy()
  await page.getByRole('button', { name: '返回上一页', exact: true }).click()
  await expect(field).toHaveValue(marker)
  await expect(main.getByLabel('操作员名称')).toHaveValue('另一个名称')
  expect(writes).toEqual([])
  expect(
    await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])),
  ).not.toContain(marker)
  await button('保存设置').click()
  await expect.poll(async () => (await read()).settings.workspace).toBe(marker)
  expect((await read()).settings.operator).toBe('另一个名称')
  expect(writes).toEqual([{ workspace: marker }])
})

test('审计按事件编号查找，点击定位确切事件，返回恢复查询和分页', async ({ page }) => {
  const { api, read, main, button, go } = await settings(page)
  for (let i = 0; i < 17; i++)
    expect(
      (await page.request.post(api + '/settings', { data: { operator: '值班员' + i } })).ok(),
    ).toBeTruthy()
  const events = (await read()).events.filter((e) => e.type === 'config.settings.saved')
  expect(events.length).toBeGreaterThan(15)
  const event = events.at(-16)!
  await go('audit')
  await expect(main.locator('h1')).toHaveText('操作审计')
  await expect(main.locator('form,.account-manager')).toHaveCount(0)
  const search = main.getByRole('searchbox')
  const rows = main.locator('.ad-audit')
  await search.fill('no-audit-id')
  await expect(main).toContainText('没有匹配的审计记录')
  await search.fill(event.id)
  await expect(rows).toHaveCount(1)
  await search.fill(event.type)
  await button('下一页').click()
  await expect(button('下一页')).toBeDisabled()
  await rows.first().click()
  await expect(page).toHaveURL(new RegExp('#trace/' + event.id + '$'))
  await expect(main.locator('.op-event[aria-pressed=true]')).toContainText(event.type)
  await page.goBack()
  await expect(search).toHaveValue(event.type)
  await expect(button('下一页')).toBeDisabled()
  await expect(rows.first()).toBeVisible()
  await search.fill('no-audit-id')
  await page.getByRole('button', { name: '返回上一页', exact: true }).click()
  await expect(main.locator('h1')).toHaveText('系统设置')
  await expect(rows.first()).toBeVisible()
})

test('账户与角色只有账户管理，三个设置入口支持英文和手机宽度', async ({ page }) => {
  const { api, main, go, button } = await settings(page)
  await go('accounts')
  await expect(main.locator('h1')).toHaveText('账户与角色')
  await expect(main.getByLabel('工作空间名称')).toHaveCount(0)
  await expect(button('工作区追踪')).toHaveCount(0)
  await button('新建账户').click()
  await expect(page.getByRole('dialog').getByLabel('账户名')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  expect(
    (await page.request.post(api + '/settings', { data: { operator: '移动端操作员' } })).ok(),
  ).toBeTruthy()
  for (const [key, name] of [
    ['accounts', 'Accounts & roles'],
    ['workspace', 'Workspace settings'],
    ['audit', 'Audit log'],
  ]) {
    if (key !== 'accounts') await go(key)
    await expect(main.locator('h1')).toHaveText(name)
    if (key === 'accounts') await expect(button('New account')).toBeEnabled()
    if (key === 'audit') await expect(main.locator('.ad-audit').first()).toBeVisible()
    expect(await main.locator('.page').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
      1,
    )
  }
})

test('运营直达设置子页均不得加载管理员账户或表单', async ({ page }) => {
  const { api, path, main } = await settings(page)
  const user = { name: '仅运营', password: randomUUID() }
  expect(
    (await page.request.post(api + '/auth/users', { data: { ...user, role: 'operator' } })).ok(),
  ).toBeTruthy()
  expect((await page.request.post(api + '/auth/login', { data: user })).ok()).toBeTruthy()
  let accesses = 0
  page.on('request', (r) => {
    if (r.url().endsWith(api + '/auth/users')) accesses++
  })
  for (const section of ['accounts', 'workspace', 'audit']) {
    await page.goto(path + '?tab=' + section)
    await expect(main).toContainText('此页面仅向管理员开放')
    await expect(main.locator('.account-manager,.ad-audit,form')).toHaveCount(0)
  }
  expect(accesses).toBe(0)
})
