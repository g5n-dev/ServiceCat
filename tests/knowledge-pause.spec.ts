import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import type { LibraryView, SearchExplanation } from '../knowledge'
import { newWorkspace } from './commitFixture'

const day = 86400000
const title = '远岚旅行卡服务期限'
const query = '远岚旅行卡'
const activeText = '远岚旅行卡自激活日起有效 30 天。'
const due = {
  title,
  keywords: [query],
  content: activeText,
  publish: true,
  reviewAfterDays: 14,
  sourceUpdatedAt: Date.now() - 35 * day,
}

async function shot(page: Page, name: string) {
  const dir = process.env.SERVICECAT_PAUSE_SHOTS
  if (dir) await page.screenshot({ path: join(dir, 'pause-' + name + '.png'), animations: 'disabled' })
}

async function workspace(page: Page) {
  const { prefix } = await newWorkspace(page)
  const key = 'pass-' + randomUUID().slice(0, 8)
  const api = prefix + '/api/knowledge'
  const tenant = api + '/tenant/documents/' + key
  const platform = '/api/knowledge/platform/documents/' + key
  const put = async (path: string, data: object) => {
    const r = await page.request.put(path, { data })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  const read = async (): Promise<LibraryView> => (await page.request.get(api)).json()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const tab = (name: string) => page.locator('.kb-tabs').getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const toggle = dialog.getByRole('checkbox', { name: '到期暂停召回' })
  const verify = button('确认内容仍有效')
  const search = async (): Promise<SearchExplanation> => {
    await page.getByLabel('模拟问题').fill(query)
    const response = page.waitForResponse((r) => r.url().endsWith(api + '/search'))
    await button('检索').click()
    const r = await response
    expect(r.request().postDataJSON()).toEqual({ query, explain: true })
    expect(r.ok()).toBeTruthy()
    return r.json()
  }
  const row = page.locator('button.kb-grid').filter({ hasText: title })
  return {
    url: prefix + '/studio#knowledge',
    tenant,
    platform,
    key,
    api,
    put,
    read,
    button,
    tab,
    dialog,
    toggle,
    verify,
    row,
    search,
  }
}

test('到期暂停策略按线上版本生效，草稿审核发布后排除，复核恢复且可显式关闭', async ({ page }) => {
  const { url, tenant, key, put, read, button, tab, dialog, toggle, verify, row, search } =
    await workspace(page)
  await put(tenant, due)
  await page.goto(url)
  await expect(row).toContainText('到期复核')
  await row.click()
  await expect(toggle).not.toBeChecked()
  await expect(verify).toBeEnabled()
  await toggle.check()
  await expect(verify).toBeDisabled()
  await button('保存草稿').click()
  await expect(row).toContainText('有新草稿')
  await expect(row).toContainText('到期复核')
  await expect(row).not.toContainText('已暂停召回')
  const stored = (await read()).tenant.find((x) => x.id === key)!
  expect(stored.pauseWhenDue).toBe(true)
  expect(!!stored.live?.pauseWhenDue).toBe(false)
  await tab('检索测试').click()
  const preview = await search()
  expect(preview.pausedCount).toBe(0)
  expect(preview.hits[0]).toMatchObject({ id: key, freshnessPenalty: 4 })
  await expect(page.locator('.kb-hit').first()).toContainText(activeText)
  await page.locator('.kb-hit').first().getByRole('button', { name: '查看线上原文' }).click()
  await expect(dialog).toContainText('到期降低排序')
  await expect(dialog).not.toContainText('已暂停召回')
  await button('返回').click()
  await tab('租户知识').click()
  await button('审核草稿（1）').click()
  await expect(dialog).toContainText('草稿已设为到期暂停召回')
  await dialog.getByText('查看当前生效内容').click()
  await expect(dialog.locator('.kb-comparison')).toContainText('到期降低排序')
  await dialog.getByLabel('选择' + title).check()
  await shot(page, 'review')
  await button('发布到当前租户').click()
  await expect(row).toContainText('已暂停召回')
  await tab('检索测试').click()
  const paused = await search()
  expect(paused.hits.some((x) => x.id === key)).toBe(false)
  expect(paused.paused).toEqual([
    expect.objectContaining({ id: key, freshnessDays: 35, reviewAfterDays: 14 }),
  ])
  await expect(page.locator('.kb-search-summary')).toContainText('已暂停召回 · 1')
  await expect(page.locator('.kb-test')).toContainText('客服会建议人工核实')
  await expect(page.locator('.kb-test')).not.toContainText(activeText)
  const excluded = page.locator('.kb-paused-row')
  await expect(excluded).toContainText('35 / 14 天')
  await shot(page, 'search')
  await excluded.getByRole('button', { name: '查看线上原文' }).click()
  await expect(dialog).toContainText('已暂停召回')
  await expect(dialog.locator('article')).toHaveText(activeText)
  await dialog.getByRole('button', { name: '复核知识' }).click()
  await expect(toggle).toBeChecked()
  await expect(verify).toBeEnabled()
  await toggle.uncheck()
  await expect(verify).toBeDisabled()
  await toggle.check()
  await shot(page, 'editor')
  const verification = page.waitForResponse((r) => r.url().endsWith(tenant + '/verify'))
  await verify.click()
  expect((await verification).ok()).toBeTruthy()
  await expect(page.getByLabel('模拟问题')).toHaveValue(query)
  await expect(page.locator('.kb-pause-note')).toContainText('请重新检索')
  const resumed = await search()
  expect(resumed.pausedCount).toBe(0)
  expect(resumed.hits[0]).toMatchObject({ id: key, freshnessPenalty: 0, freshnessDays: 0 })
  await expect(excluded).toHaveCount(0)
  await expect(page.locator('.kb-hit').first()).toContainText(activeText)
  await tab('租户知识').click()
  await row.click()
  await expect(toggle).toBeChecked()
  await toggle.uncheck()
  const save = page.waitForResponse((r) => r.url().endsWith(tenant) && r.request().method() === 'PUT')
  await button('发布知识').click()
  const off = await save
  expect(off.ok()).toBeTruthy()
  expect(off.request().postDataJSON().pauseWhenDue).toBe(false)
  expect(!!(await read()).tenant.find((x) => x.id === key)?.pauseWhenDue).toBe(false)
})

test('同题跨库只按生效版判断，平台暂停时仍可核对原文，不可代复核，私有草稿不外露', async ({ page }) => {
  const { url, tenant, platform, key, put, button, tab, dialog, search } = await workspace(page)
  try {
    const shared = { ...due, pauseWhenDue: true, content: '远岚旅行卡自激活日起有效 20 天。' }
    await put(platform, shared)
    await put(platform, {
      ...shared,
      content: '平台未核准的草稿，期限 60 天。',
      pauseWhenDue: false,
      publish: false,
    })
    await put(tenant, due)
    await put(tenant, { ...due, content: '租户草稿，期限 45 天。', pauseWhenDue: true, publish: false })
    await page.goto(url)
    await button('同题核查').click()
    const local = dialog.getByRole('article', { name: '基准文档' })
    const other = dialog.getByRole('article', { name: '对照文档' })
    await expect(local).toContainText('到期复核')
    await expect(local).not.toContainText('已暂停召回')
    await expect(other).toContainText('已暂停召回')
    await expect(other).not.toContainText('编辑知识')
    await expect(dialog).not.toContainText('未核准')
    await expect(local.locator('blockquote')).toHaveText(activeText)
    await expect(other.locator('blockquote')).toHaveText(shared.content)
    await shot(page, 'compare')
    await page.keyboard.press('Escape')
    await tab('检索测试').click()
    const result = await search()
    expect(result.hits[0]).toMatchObject({ id: key, scope: 'tenant' })
    expect(result.paused).toEqual([expect.objectContaining({ id: key, scope: 'platform' })])
    const paused = page.locator('.kb-paused-row')
    await expect(paused).toContainText('平台知识')
    await expect(paused.getByRole('button', { name: '复核知识' })).toHaveCount(0)
    await expect(page.locator('.kb-test')).not.toContainText('未核准')
    await expect(page.locator('.kb-test')).not.toContainText(shared.content)
    await shot(page, 'mixed')
    await paused.getByRole('button', { name: '查看线上原文' }).click()
    await expect(dialog.locator('article')).toHaveText(shared.content)
    await expect(dialog).not.toContainText('有新草稿')
    await expect(dialog.getByRole('button', { name: /复核知识|编辑草稿/ })).toHaveCount(0)
  } finally {
    await page.request.delete(platform)
  }
})

test('超过八篇按最早到期展示，320px 英文界面可定位暂停文章，旧接口数组仍能显示', async ({ page }) => {
  const { url, tenant, api, put, button, tab, dialog, search } = await workspace(page)
  for (let i = 1; i <= 10; i++)
    await put(tenant + '-' + i, {
      ...due,
      title: title + ' · ' + i,
      pauseWhenDue: true,
      sourceUpdatedAt: Date.now() - (20 + i) * day,
    })
  await page.goto(url + '?tab=search')
  const result = await search()
  expect(result.pausedCount).toBe(10)
  expect(result.paused).toHaveLength(8)
  const paused = page.locator('.kb-paused-row')
  await expect(paused).toHaveCount(8)
  await expect(paused.first()).toContainText(title + ' · 10')
  await expect(paused.last()).toContainText(title + ' · 3')
  await expect(page.locator('.kb-paused-heading')).toContainText('仅展示前 8 篇')
  await button('外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.getByRole('radio', { name: 'Dark', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 660 })
  await expect(page.locator('.kb-search-summary')).toContainText('Retrieval paused · 10')
  await expect(page.locator('.kb-paused-heading')).toContainText('Showing the first 8')
  const panel = page.locator('.kb-test')
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.locator('.kb-paused-count').click()
  await expect(paused.first()).toBeInViewport()
  await shot(page, 'mobile')
  await paused.first().getByRole('button', { name: 'Review article' }).click()
  const policy = dialog.getByRole('checkbox', { name: 'Pause retrieval when review is due' })
  await expect(policy).toBeChecked()
  await dialog.locator('.foot').scrollIntoViewIfNeeded()
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await shot(page, 'mobile-editor')
  await page.keyboard.press('Escape')
  await expect(tab('Test retrieval')).toBeVisible()
  await put(tenant, due)
  // Simulate a server predating diagnostics by making a real legacy query.
  await page.route(
    '**' + api + '/search',
    async (route) => {
      const response = await route.fetch({ postData: { query } })
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  await button('Search').click()
  await expect(page.locator('.kb-hit').first()).toContainText(activeText)
  await expect(paused).toHaveCount(0)
  await expect(page.locator('.kb-search-summary')).toHaveCount(0)
})

test('到期列表仅看暂停，最后一篇复核后恢复其他到期项，再次到期不自动勾选', async ({ page }) => {
  const { url, tenant, put, button, verify, row, tab } = await workspace(page)
  const other = '远岚旅行卡补卡规则'
  await put(tenant, { ...due, pauseWhenDue: true })
  await put(tenant + '-other', { ...due, title: other })
  await page.goto(url)
  const only = page.getByRole('checkbox', { name: '仅看暂停' })
  await expect(only).toHaveCount(0)
  await button('到期复核').click()
  const list = page.locator('button.kb-grid')
  await expect(list).toHaveCount(2)
  await expect(row).toContainText('已暂停召回')
  await expect(list.filter({ hasText: other })).toContainText('到期复核')
  await shot(page, 'due-list')
  await only.check()
  await expect(list).toHaveCount(1)
  await page.setViewportSize({ width: 320, height: 660 })
  expect(
    await page.locator('.kb-index').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1)
  await row.click()
  await verify.click()
  await expect(only).toHaveCount(0)
  await expect(list).toHaveCount(1)
  await expect(list).toContainText(other)
  await expect(button('到期复核')).toHaveAttribute('aria-pressed', 'true')
  await put(tenant + '-new', { ...due, title: '旅行卡激活说明', pauseWhenDue: true })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(list).toHaveCount(2)
  await expect(only).not.toBeChecked()
  await expect(tab('租户知识')).toHaveAttribute('aria-pressed', 'true')
})

test('检索测试和访客问包邮都遵守免运费条款的暂停，复核后同一问法恢复引用', async ({ page }) => {
  const { url, tenant, put, tab, button, verify, dialog } = await workspace(page)
  const content = '订单满 99 元免运费。'
  await put(tenant, { ...due, title: '免运费', keywords: ['免运费'], content, pauseWhenDue: true })
  await page.goto(url)
  await tab('检索测试').click()
  const field = page.getByLabel('模拟问题')
  await field.fill('包邮')
  await button('检索').click()
  const summary = page.locator('.kb-search-summary')
  await expect(summary).toContainText('按别名匹配 · 免运费')
  await expect(summary).toContainText('已暂停召回 · 1')
  await expect(page.locator('.kb-test')).not.toContainText(content)
  await shot(page, 'alias')
  const guest = await page.context().newPage()
  await guest.goto(url.replace('/studio#knowledge', '/chat'))
  await guest.getByRole('button', { name: '以访客身份咨询' }).click()
  const ask = async () => {
    const send = guest.getByRole('button', { name: '发送', exact: true })
    await guest.getByLabel('输入消息').fill('包邮')
    await send.click()
  }
  await ask()
  const replies = guest.locator('.portal-turn.assistant')
  await expect(replies.first()).toContainText('暂时无法确认')
  await expect(replies.first()).not.toContainText('99')
  await page.locator('.kb-paused-row').getByRole('button', { name: '复核知识' }).click()
  await expect(verify).toBeEnabled()
  await verify.click()
  await expect(dialog).toBeHidden()
  await button('检索').click()
  await expect(summary).toContainText('按别名匹配 · 免运费')
  await expect(page.locator('.kb-hit').first()).toContainText(content)
  await ask()
  await expect(replies.nth(1)).toContainText(content)
  await field.fill('免运费')
  await button('检索').click()
  await expect(summary).toContainText('检索命中 · 1')
  await expect(summary).not.toContainText('按别名匹配')
  await guest.close()
})
