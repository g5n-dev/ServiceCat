import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import type { LibraryView } from '../knowledge'
import { newWorkspace } from './commitFixture'

function documents(page: Page, prefix = '') {
  const id = 'kb-' + randomUUID().slice(0, 8)
  const title = '茶叶保存' + id
  const query = 'private-' + randomUUID().slice(0, 12)
  const tenant = prefix + '/api/knowledge/tenant/documents/' + id
  const platform = '/api/knowledge/platform/documents/' + id
  async function write(path: string, content: string, publish = true) {
    const response = await page.request.put(path, { data: { title, keywords: [query], content, publish } })
    expect(response.ok()).toBeTruthy()
  }
  async function search() {
    await page.goto(prefix + '/studio#knowledge?tab=search')
    await page.getByLabel('模拟问题').fill(query)
    await page.getByRole('button', { name: '检索', exact: true }).click()
  }
  const hit = (scope: string) => page.locator('.kb-hit').filter({ hasText: title }).filter({ hasText: scope })
  const dialog = page.getByRole('dialog')
  return {
    title,
    query,
    id,
    tenant,
    platform,
    write,
    search,
    dialog,
    tenantHit: hit('租户知识'),
    platformHit: hit('平台知识'),
  }
}

test('检索同 ID 的跨库文章，读线上原文、编辑同库草稿后返回，搜索和星图均不混淆草稿', async ({ page }) => {
  const { title, query, id, platform, tenant, write, search, dialog, platformHit, tenantHit } =
    documents(page)
  const live = '平台首段已发布。\n\n平台尾段完整说明。'
  try {
    await write(platform, live)
    await write(tenant, '租户原文')
    await write(platform, '平台新草稿', false)
    await write(tenant, '租户待发草稿', false)
    await search()
    await platformHit.getByRole('button', { name: '查看线上原文' }).click()
    await expect(page).toHaveURL(/#knowledge\?tab=platform$/)
    await expect(dialog.locator('article')).toHaveText(live)
    await dialog.getByRole('button', { name: '编辑草稿' }).click()
    await expect(dialog.getByLabel('知识正文')).toHaveValue('平台新草稿')
    await dialog.getByLabel('知识正文').fill('平台修订草稿')
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT')
    await dialog.getByRole('button', { name: '保存草稿' }).click()
    expect(new URL((await saved).url()).pathname).toBe(platform)
    await expect(page.getByLabel('模拟问题')).toHaveValue(query)
    const view: LibraryView = await (await page.request.get('/api/knowledge')).json()
    expect(view.tenant.find((row) => row.id === id)?.content).toBe('租户待发草稿')
    expect(view.platform.find((row) => row.id === id)).toMatchObject({
      content: '平台修订草稿',
      live: { content: live },
    })
    await tenantHit.getByRole('button', { name: '编辑草稿' }).click()
    await expect(dialog.getByLabel('知识正文')).toHaveValue('租户待发草稿')
    await page.keyboard.press('Escape')
    await expect(page.getByLabel('模拟问题')).toHaveValue(query)
    expect(
      await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])),
    ).not.toContain(query)
    await page.locator('.kb-tabs').getByText('知识星图').click()
    const side = page.locator('.ks aside')
    await page.getByLabel('搜索实体').fill(title)
    await side.locator('.ks-item').filter({ hasText: '租户知识' }).filter({ hasText: title }).click()
    await side.getByRole('button', { name: '查看原文' }).click()
    await expect(dialog.locator('article')).toHaveText('租户原文')
    await page.keyboard.press('Escape')
    await side.getByRole('button', { name: '查看草稿' }).click()
    await expect(dialog).toContainText('租户待发草稿')
  } finally {
    await page.request.delete(tenant)
    await page.request.delete(platform)
  }
})

test('只读平台命中可查看与反查，改版、删除重建后旧命中无法进入编辑器', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const { query, platform, tenant, write, search, dialog, platformHit, tenantHit } = documents(page, prefix)
  try {
    await write(platform, '平台原文')
    await write(platform, '绝密草稿', false)
    await write(tenant, '原始版本')
    await page.setViewportSize({ width: 320, height: 660 })
    await search()
    await expect(platformHit.getByRole('button', { name: '引用案例' })).toBeVisible()
    await expect(platformHit.getByRole('button', { name: '编辑草稿' })).toHaveCount(0)
    await platformHit.getByRole('button', { name: '查看线上原文' }).click()
    await expect(dialog.locator('article')).toHaveText('平台原文')
    await expect(dialog.getByRole('button', { name: '编辑草稿' })).toHaveCount(0)
    await page.goBack()
    await expect(page.getByLabel('模拟问题')).toHaveValue(query)
    expect(await platformHit.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await write(tenant, '改版正文')
    await tenantHit.getByRole('button', { name: '查看线上原文' }).click()
    await expect(dialog.getByRole('alert')).toContainText('线上知识已变更或撤回')
    await expect(dialog).not.toContainText('改版正文')
    await page.goBack()
    await page.getByRole('button', { name: '检索', exact: true }).click()
    await expect(tenantHit).toContainText('改版正文')
    expect((await page.request.delete(tenant)).ok()).toBeTruthy()
    await write(tenant, '改版正文')
    await tenantHit.getByRole('button', { name: '编辑草稿' }).click()
    await expect(dialog.getByRole('alert')).toContainText('线上知识已变更或撤回')
    await expect(dialog.getByLabel('知识正文')).toHaveCount(0)
  } finally {
    await page.request.delete(platform)
  }
})

test('打开编辑后并发改稿保留输入且不允许覆盖，撤回后不能从旧结果查看正文', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const { tenant, write, query, search, dialog, tenantHit, id } = documents(page, prefix)
  await write(tenant, '仍在线上的正文')
  await search()
  await tenantHit.getByRole('button', { name: '编辑草稿' }).click()
  await dialog.getByLabel('知识正文').fill('本地尚未提交')
  const writes: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'PUT') writes.push(request.url())
  })
  await write(tenant, '其他人的最新草稿', false)
  // A focus refresh also covers platform changes that do not appear on this tenant's event stream.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(dialog.getByRole('alert')).toContainText('知识内容已变更')
  await expect(dialog.getByLabel('知识正文')).toHaveValue('本地尚未提交')
  await expect(dialog.getByRole('button', { name: '保存草稿' })).toHaveCount(0)
  await dialog.getByRole('button', { name: '返回' }).click()
  await expect(page.getByLabel('模拟问题')).toHaveValue(query)
  const latest: LibraryView = await (await page.request.get(prefix + '/api/knowledge')).json()
  expect(latest.tenant.find((row) => row.id === id)?.content).toBe('其他人的最新草稿')
  expect(writes).toEqual([])
  expect((await page.request.post(tenant + '/withdraw', { data: {} })).ok()).toBeTruthy()
  await tenantHit.getByRole('button', { name: '查看线上原文' }).click()
  await expect(dialog.getByRole('alert')).toContainText('线上知识已变更或撤回')
  await expect(dialog.locator('article')).toHaveCount(0)
})
