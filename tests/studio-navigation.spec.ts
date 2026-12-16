import { expect, test } from '@playwright/test'
import type { State } from '../shared.ts'

test('搜索打开的智能体关闭后可重新搜索，返回列表保留筛选且无重复历史', async ({ page, request }) => {
  const { agents } = (await (await request.get('/api/state')).json()) as State
  const agent = agents[0]
  const dialog = page.getByRole('dialog')
  const findAgent = async () => {
    await page.keyboard.press('Control+k')
    await page.getByPlaceholder('搜索页面、客户、消息或智能体').fill(agent.name)
    await dialog.getByRole('button', { name: agent.name, exact: true }).click()
    await expect(page).toHaveURL('/studio#agents/' + encodeURIComponent(agent.id))
    await expect(dialog.getByLabel('名称')).toHaveValue(agent.name)
  }
  await page.goto('/studio#overview')
  await expect(page.locator('.ad-stack').first()).toBeVisible()
  await findAgent()
  await page.keyboard.press('Escape')
  await expect(page).toHaveURL('/studio#agents')
  await expect(dialog).toHaveCount(0)
  await page.getByRole('button', { name: /^已启用\s*\d+$/ }).click()
  await expect(page).toHaveURL('/studio#agents?tab=enabled')
  const search = page.getByPlaceholder('搜索智能体')
  await search.fill(agent.name)
  await findAgent()
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page).toHaveURL('/studio#agents?tab=enabled')
  await expect(search).toHaveValue(agent.name)
  await expect(dialog).toHaveCount(0)
  const back = page.getByRole('button', { name: '返回上一页' })
  await back.click()
  await expect(page).toHaveURL('/studio#agents')
  await back.click()
  await expect(page).toHaveURL('/studio#overview')
})

test('直达能力和意图详情关闭后保留分类，刷新、后退都不重开弹窗', async ({ page }) => {
  const dialog = page.getByRole('dialog')
  await page.goto('/studio#capabilities/order.query?tab=builtin')
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page).toHaveURL('/studio#capabilities?tab=builtin')
  await page.reload()
  await expect(page.getByRole('button', { name: /^内置\s*\d+$/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(dialog).toHaveCount(0)
  await page.goto('/studio#intents/order.query?tab=order')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(page).toHaveURL('/studio#intents?tab=order')
  await expect(page.getByLabel('意图分组')).toHaveValue('order')
  await expect(dialog).toHaveCount(0)
  await page.goBack()
  await expect(page).toHaveURL('/studio#capabilities?tab=builtin')
  await expect(page.getByRole('button', { name: /^内置\s*\d+$/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(dialog).toHaveCount(0)
})

test('跳转模型配置后返回智能体草稿，取消后不保留输入', async ({ page }) => {
  const name = '未保存的智能体草稿'
  const description = '返回时保留的简介'
  const dialog = page.getByRole('dialog')
  const create = page.getByRole('button', { name: '新建智能体', exact: true })
  await page.goto('/studio#agents')
  await create.click()
  await dialog.getByLabel('名称').fill(name)
  await dialog.getByLabel('简介').fill(description)
  await dialog.getByRole('button', { name: '去配置' }).click()
  await expect(page).toHaveURL('/studio#models')
  await page.getByRole('button', { name: '返回上一页' }).click()
  await expect(page).toHaveURL('/studio#agents')
  await expect(dialog.getByLabel('名称')).toHaveValue(name)
  await expect(dialog.getByLabel('简介')).toHaveValue(description)
  const persisted = await page.evaluate(() =>
    JSON.stringify([location.href, history.state, localStorage, sessionStorage]),
  )
  expect(persisted).not.toContain(name)
  expect(persisted).not.toContain(description)
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await create.click()
  await expect(dialog.getByLabel('名称')).toBeEmpty()
  await expect(dialog.getByLabel('简介')).toBeEmpty()
})
