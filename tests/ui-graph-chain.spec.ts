import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'

test('知识星图双窗口编辑冲突保留草稿，实体与关系可保存、重载、修改及删除', async ({ page, context }) => {
  const suffix = randomUUID().slice(0, 7)
  const first = '仓库' + suffix,
    before = '门店' + suffix,
    after = '分店' + suffix
  const route = '/studio#knowledge?tab=ontology'
  const area = page.locator('.ks aside')
  const dialog = page.getByRole('dialog')
  const button = (label: string) => page.getByRole('button', { name: label, exact: true })
  const save = async (kind: 'nodes' | 'edges', method: 'POST' | 'PUT' | 'DELETE') => {
    const response = page.waitForResponse(
      (r) => r.url().includes('/knowledge/ontology/' + kind) && r.request().method() === method,
    )
    await dialog.getByRole('button', { name: method === 'DELETE' ? '确认删除' : '保存', exact: true }).click()
    expect((await response).ok()).toBeTruthy()
    await expect(dialog).toHaveCount(0)
  }
  const choose = async (p: Page, name: string) => {
    await p.getByLabel('搜索实体').fill(name)
    await p.locator('.ks aside .ks-item').filter({ hasText: name }).click()
    await expect(p.locator('.ks aside h2')).toHaveText(name)
  }
  await page.goto(route)
  for (const name of [first, before]) {
    await button('新建实体').click()
    await dialog.getByLabel('实体名称').fill(name)
    await save('nodes', 'POST')
    await expect(area.locator('h2')).toHaveText(name)
  }
  const other = await context.newPage()
  await other.goto(route)
  await choose(other, before)
  await other.getByTitle('编辑实体').click()
  const draft = other.getByRole('dialog').getByLabel('实体名称')
  await draft.fill('旧窗口' + suffix)
  await page.getByTitle('编辑实体').click()
  await dialog.getByLabel('实体名称').fill(after)
  await save('nodes', 'PUT')
  await expect(area.locator('h2')).toHaveText(after)
  const conflict = other.waitForResponse(
    (r) => r.request().method() === 'PUT' && r.url().includes('/ontology/nodes/'),
  )
  await other.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click()
  expect((await conflict).status()).toBe(409)
  await expect(other.getByRole('dialog').getByRole('alert')).toContainText('已变更')
  await expect(draft).toHaveValue('旧窗口' + suffix)
  await other.reload()
  await choose(other, after)
  await other.close()

  await button('建立关系').click()
  const end = dialog.getByLabel('终点实体')
  const option = end.getByRole('option').filter({ hasText: first })
  await end.selectOption({ label: (await option.textContent()) || first })
  await save('edges', 'POST')
  await expect(area.locator('.ks-item')).toContainText(first)
  await page.getByTitle('编辑关系').click()
  await dialog.getByLabel('关系类型').selectOption('requires')
  await dialog.getByLabel('说明').fill('调拨' + suffix)
  await save('edges', 'PUT')
  await page.reload()
  await choose(page, after)
  await expect(area.locator('.ks-item')).toContainText('依赖')
  await expect(area.locator('.ks-item')).toContainText('调拨' + suffix)
  await page.getByTitle('删除关系').click()
  await save('edges', 'DELETE')
  await expect(area.getByText('尚未关联其他实体')).toBeVisible()
  for (const name of [after, first]) {
    await choose(page, name)
    await page.getByTitle('删除实体').click()
    await save('nodes', 'DELETE')
  }
  await page.reload()
  await page.getByLabel('搜索实体').fill(suffix)
  await expect(area).toContainText('搜索结果 · 0')
})
