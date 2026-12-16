import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

test('重扫后的归类档案可从规则反查、比对原轮、回放当前路由并保留筛选', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(api + path, { data })
    expect(res.ok(), await res.text()).toBe(true)
    return res.json()
  }
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const library = button('案例与规则')
  for (const text of ['下载发票', '我要下载发票', '我想下载发票']) {
    const { id } = await post('/sessions', { agentId: 'mia', channel: 'chat' })
    await post('/sessions/' + id + '/messages', { text })
  }
  await page.goto(prefix + '/studio#insights?tab=discovery')
  await library.click()
  await expect(dialog).toContainText('暂无归类记录')
  await page.keyboard.press('Escape')
  await button('立即扫描').click()
  await expect(page.locator('.di-item')).toHaveCount(1)
  const original = {
    id: 'invoice-dl',
    type: 'invoice.download',
    name: '发票下载',
    keywords: ['索取凭证'],
    priority: 20,
    risk: 'low',
    enabled: false,
    capabilityId: '',
  }
  const other = { ...original, id: 'invoice-alt', type: 'invoice.alternate', name: '发票备用流程' }
  await post('/rules', original)
  await post('/rules', other)
  const assign = async (id: string) => {
    await page.getByLabel('选择归类意图').selectOption(id)
    await button('确认归类').click()
    await expect(page.locator('.di-item')).toHaveCount(0)
  }
  await assign(original.id)
  await page.locator('.di-tabs button').filter({ hasText: '已归类' }).click()
  await button('恢复待确认').click()
  await page.locator('.di-tabs button').filter({ hasText: '待确认' }).click()
  await assign(other.id)
  await post('/rules', {
    ...original,
    enabled: true,
    priority: 190,
    keywords: ['下载发票'],
    capabilityId: 'knowledge.query',
  })
  await button('扫描设置').click()
  await dialog.getByLabel('最少出现轮次').fill('4')
  await button('保存设置').click()
  await button('立即扫描').click()
  await expect(page.locator('.di-empty')).toContainText('暂无达到门槛')
  await page.reload()
  await library.click()
  await expect(dialog.locator('.dl-item')).toHaveCount(2)
  await button('回放对比').click()
  await expect(dialog.getByRole('status')).toContainText('未命中 3')
  const search = dialog.getByLabel('搜索关联案例')
  await search.fill('我想下载发票')
  await dialog.getByLabel('筛选关联规则').selectOption(original.id)
  await expect(dialog.locator('.dl-item')).toHaveCount(1)
  await expect(dialog.locator('.dl-detail')).toContainText('归类已解除')
  await expect(dialog.locator('.dl-detail')).toContainText('确认人 admin')
  await expect(dialog.getByRole('status')).toHaveCount(0)
  await dialog.locator('.dl-diff summary').click()
  await expect(dialog.locator('.dl-changed')).toHaveCount(4)
  await expect(dialog.getByRole('row', { name: /关键词/ })).toContainText('索取凭证')
  await expect(dialog.getByRole('row', { name: /关键词/ })).toContainText('下载发票')
  await expect(dialog.getByRole('row', { name: /能力标识/ })).toContainText('knowledge.query')
  const snapshot = (await state()).intentDiscovery!
  const req = page.waitForRequest((r) => r.url().endsWith('/quality/discovery/replay'))
  await button('回放对比').click()
  expect((await req).postDataJSON()).toEqual({ assetRevision: snapshot.assets![1].revision })
  await expect(dialog.getByRole('status')).toContainText('命中目标 3')
  await expect(
    dialog.locator('.dl-scores').filter({ hasText: '未识别' }).filter({ hasText: original.type }),
  ).toHaveCount(3)
  expect((await state()).intentDiscovery).toEqual(snapshot)
  await button('查看轮次').first().click()
  await expect(page).toHaveURL(/#quality\/[^?]+\?tab=metrics$/)
  await page.goBack()
  await expect(search).toHaveValue('我想下载发票')
  await expect(dialog.getByLabel('筛选关联规则')).toHaveValue(original.id)
  await button('查看规则').click()
  await expect(dialog.getByLabel('意图名称')).toHaveValue(original.name)
  await page.keyboard.press('Escape')
  await expect(search).toHaveValue('我想下载发票')
  await button('对比会话（最多 4 个）').click()
  await expect(page).toHaveURL(/#sessions\/[^?]+\?tab=compare$/)
  await page.goBack()
  await expect(search).toHaveValue('我想下载发票')
  await page.goto(prefix + '/studio#intents')
  const row = page.locator('.dl-row').filter({ hasText: original.type })
  await row.getByRole('button', { name: '关联案例' }).click()
  await expect(dialog.getByLabel('筛选关联规则')).toHaveValue(original.id)
  await expect(dialog.locator('.dl-item')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await button('外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await row.getByRole('button', { name: 'Linked cases' }).click()
  await dialog.locator('.dl-diff summary').click()
  await button('Replay & compare').click()
  await expect(dialog.getByRole('status')).toContainText('Target matched 3')
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  // Removing the live definition invalidates the replay, but not the historical rule or source cases.
  expect((await page.request.delete(api + '/rules/' + original.id)).ok()).toBe(true)
  await expect(dialog.locator('.dl-diff summary')).toContainText('Rule removed')
  await expect(dialog.getByRole('status')).toHaveCount(0)
  await expect(dialog.locator('.dl-diff table')).toContainText('索取凭证')
  await expect(button('View rule')).toHaveCount(0)
  await button('Replay & compare').click()
  await expect(dialog.getByRole('status')).toContainText('No match 3')
})
