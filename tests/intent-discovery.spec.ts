import { test, expect, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

function expectInvoicePhrases(keywords: string[]) {
  expect(keywords).toEqual(expect.arrayContaining(['发票怎么开', '开发票', '开个发票']))
  expect(keywords).not.toContain('发票')
  expect(new Set(keywords).size).toBe(keywords.length)
}

async function setup(page: Page, messages = ['发票怎么开', '怎么开发票', '我想开个发票']) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  for (const text of messages) {
    const created = await page.request.post(api + '/sessions', { data: { agentId: 'mia', channel: 'chat' } })
    expect(created.status()).toBe(201)
    const { id } = await created.json()
    const response = await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })
    expect(response.ok()).toBe(true)
  }
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  await page.goto(prefix + '/studio#insights')
  await page.locator('.page-head').getByRole('button', { name: '高频意图' }).click()
  await expect(page).toHaveURL(/#insights\?tab=discovery$/)
  await expect(page.locator('.di-overview')).toContainText('每 20 分钟自动扫描')
  return { api, state }
}

test('高频意图发现可核对原轮、生成停用草稿、关联意图、忽略与恢复，人工确认前不改规则', async ({ page }) => {
  const { state } = await setup(page)
  const old = (await state()).rules
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const group = page.locator('.di-item')
  await button('立即扫描').click()
  await expect(group).toHaveCount(1)
  await expect(group).toContainText('开具发票')
  await expect(group).toContainText('3 个会话')
  await expect(page.locator('.di-mix')).toContainText('未匹配 3')
  await expect(page.locator('.di-samples button')).toHaveCount(3)
  const search = page.getByLabel('搜索分组或关键词')
  await search.fill('发票')
  await page.locator('.di-samples button').first().click()
  await expect(page).toHaveURL(/#quality\/[^?]+\?tab=metrics$/)
  await page.goBack()
  await expect(search).toHaveValue('发票')
  await expect(group).toHaveAttribute('aria-pressed', 'true')
  const select = page.getByLabel('选择归类意图')
  const phrases = async () =>
    (await dialog.getByLabel('关键词', { exact: true }).inputValue()).split('，').map((word) => word.trim())
  await select.selectOption(old[0].id)
  await button('补充表达').click()
  await expect(dialog.locator('.st-discovery-source')).toContainText('发票')
  const merged = await phrases()
  expectInvoicePhrases(merged)
  expect(merged).toEqual(expect.arrayContaining(old[0].keywords))
  await expect(dialog.getByLabel('意图名称')).toHaveValue(old[0].name)
  await button('取消').click()
  await expect(select).toHaveValue(old[0].id)
  expect((await state()).rules).toEqual(old)
  await button('新建意图').click()
  await expect(dialog.getByRole('switch', { name: '启用意图' })).toHaveAttribute('aria-checked', 'false')
  await expect(dialog.getByLabel('意图名称')).toHaveValue('开具发票')
  expectInvoicePhrases(await phrases())
  await dialog.getByLabel('意图名称').fill('办理电子发票')
  await dialog.getByLabel('意图标识').fill('invoice.create')
  await button('保存意图').click()
  await expect(dialog).toHaveCount(0)
  const next = (await state()).rules.find((r) => r.type === 'invoice.create')!
  expect(next.enabled).toBe(false)
  expectInvoicePhrases(next.keywords)
  await expect(select).toHaveValue(next.id)
  await expect(search).toHaveValue('发票')
  await expect(group).toHaveAttribute('aria-pressed', 'true')
  expect((await state()).intentDiscovery?.reviews).toHaveLength(0)
  await button('确认归类').click()
  await expect(group).toHaveCount(0)
  await page.locator('.di-tabs button').filter({ hasText: '已归类' }).click()
  await expect(page.locator('.di-resolution')).toContainText('办理电子发票')
  await button('立即扫描').click()
  await page.locator('.di-tabs button').filter({ hasText: '已归类' }).click()
  await expect(group).toHaveCount(1)
  await button('恢复待确认').click()
  await page.locator('.di-tabs button').filter({ hasText: '待确认' }).click()
  await button('忽略此组').click()
  await expect(group).toHaveCount(0)
  await page.reload()
  await page.locator('.di-tabs button').filter({ hasText: '已忽略' }).click()
  await expect(group).toHaveCount(1)
  await button('恢复待确认').click()
  await page.locator('.di-tabs button').filter({ hasText: '待确认' }).click()
  await expect(group).toHaveCount(1)
  expect((await state()).rules.find((r) => r.id === next.id)).toEqual(next)
})

test('发现草稿核对同一规则和其他已启用规则的宽泛词，提醒随编辑变化且不阻断保存', async ({ page }) => {
  const { api, state } = await setup(page, ['下载发票', '我要下载发票', '我想下载发票'])
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const notice = dialog.locator('.st-overlap')
  await button('立即扫描').click()
  await expect(page.locator('.di-item')).toContainText('下载发票')
  // These rules arrive after the scan, while the original unmatched group is under review.
  const broad = {
    id: 'invoices-broad',
    type: 'invoice.all',
    name: '通用票据',
    keywords: ['发票'],
    priority: 90,
    enabled: true,
    risk: 'low',
    capabilityId: '',
  }
  for (const data of [
    { ...broad, id: 'inactive', type: 'invoice.off', name: '停用票据', enabled: false },
    ...[1, 2, 3, 4].map((i) => ({
      ...broad,
      id: 'receipts-' + i,
      type: 'receipt.request' + i,
      name: '收据办理' + i,
      keywords: ['下载收据', 'download receipt'],
    })),
    broad,
  ])
    expect((await page.request.post(api + '/rules', { data })).ok()).toBe(true)
  const original = (await state()).rules
  await page.getByLabel('选择归类意图').selectOption(broad.id)
  await button('补充表达').click()
  const words = dialog.getByLabel('关键词', { exact: true })
  await expect(words).toHaveValue('发票，下载发票')
  await expect(notice).toContainText('本意图的「发票」已覆盖「下载发票」')
  await expect(notice).not.toContainText('停用票据')
  await words.fill('下载发票')
  await expect(notice).toHaveCount(0)
  await button('取消').click()
  await button('新建意图').click()
  await expect(words).toHaveValue('下载发票')
  await expect(notice).toContainText('已启用意图「通用票据」的「发票」也能匹配「下载发票」')
  await expect(notice).not.toContainText('停用票据')
  await words.fill('我要下载收据，Download receipt copy')
  await expect(notice).toContainText('仅列出前 3 个重叠意图')
  await expect(notice.locator('p').filter({ hasText: '收据办理' })).toHaveCount(3)
  await words.fill('不要下载收据，Do not download receipt')
  await expect(notice).toHaveCount(0)
  await button('取消').click()
  expect((await state()).rules).toEqual(original)
  await button('外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await button('New intent').click()
  await expect(notice).toContainText('The active intent “通用票据” also matches “下载发票”')
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await dialog.getByLabel('Intent ID').fill('invoice.download')
  await button('Save intent').click()
  await expect(dialog).toHaveCount(0)
  const result = await state()
  expect(result.rules.find((r) => r.type === 'invoice.download')).toMatchObject({
    enabled: false,
    keywords: ['下载发票'],
  })
  expect(result.rules.filter((r) => r.type !== 'invoice.download')).toEqual(original)
  expect(result.intentDiscovery?.reviews).toHaveLength(0)
})

test('只含 invoice 的分组不预填宽泛词，补充到已有规则须先输入具体表达', async ({ page }) => {
  const { api, state } = await setup(page, ['invoice', 'Invoice', 'invoice please'])
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const words = dialog.getByLabel('关键词', { exact: true })
  await button('立即扫描').click()
  await expect(page.locator('.di-item')).toContainText('invoice')
  await button('新建意图').click()
  await expect(words).toHaveValue('')
  await expect(dialog.locator('.st-discovery-source')).toContainText('手动填写含具体动作的关键词')
  await expect(button('保存意图')).toBeDisabled()
  await button('取消').click()

  const target = { ...(await state()).rules[0], id: 'broad-en', type: 'invoice.en', keywords: ['invoice'] }
  expect((await page.request.post(api + '/rules', { data: target })).ok()).toBe(true)
  const before = (await state()).rules
  await page.getByLabel('选择归类意图').selectOption(target.id)
  await button('补充表达').click()
  await expect(words).toHaveValue('invoice')
  await expect(dialog.locator('.st-discovery-source')).toContainText('未提取到明确动作')
  await expect(button('保存意图')).toBeDisabled()
  await words.fill('invoice, INVOICE')
  await expect(button('保存意图')).toBeDisabled()
  await words.fill('invoice, Download invoice')
  await expect(dialog.locator('.st-overlap')).toContainText('「invoice」已覆盖「Download invoice」')
  await expect(button('保存意图')).toBeEnabled()
  await button('取消').click()
  expect((await state()).rules).toEqual(before)
})

test('清空归类后保存失败或取消不回填，重试成功只在来源窗口选中新规则', async ({ page, context }) => {
  const { api, state } = await setup(page)
  const prior = (await state()).rules[0]
  const select = page.getByLabel('选择归类意图')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('立即扫描').click()
  await select.selectOption(prior.id)
  await select.selectOption('')
  const mirror = await context.newPage()
  await mirror.goto(page.url())
  const other = mirror.getByLabel('选择归类意图')
  await other.selectOption(prior.id)
  const create = async () => {
    await button('新建意图').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('意图名称').fill('电子票申请')
    await dialog.getByLabel('意图标识').fill('invoice.apply')
    await button('保存意图').click()
  }
  await page.route(
    '**' + api + '/rules',
    (route) => route.fulfill({ status: 503, json: { error: '暂时无法保存' } }),
    { times: 1 },
  )
  await create()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('暂时无法保存')
  await button('取消').click()
  await expect(select).toHaveValue('')
  await expect(button('确认归类')).toBeDisabled()
  await create()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const saved = (await state()).rules.find((r) => r.type === 'invoice.apply')!
  await expect(select).toHaveValue(saved.id)
  await expect(other.locator('option').filter({ hasText: '电子票申请' })).toHaveCount(1)
  await expect(other).toHaveValue(prior.id)
  expect((await state()).intentDiscovery?.reviews).toHaveLength(0)
  await mirror.close()
})

test('调整归类门槛、关闭定时后仍可手动扫描，双窗口旧设置不可覆盖，窄屏与英文界面可用', async ({ page }) => {
  const { api, state } = await setup(page)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  await button('扫描设置').click()
  const current = (await state()).intentDiscovery!
  const changed = await page.request.post(api + '/quality/discovery/settings', {
    data: { revision: current.revision, config: { ...current.config, intervalMinutes: 15 } },
  })
  expect(changed.ok()).toBe(true)
  await expect(dialog.getByRole('alert')).toContainText('已更新')
  await button('重新载入设置').click()
  await expect(dialog.getByLabel('扫描间隔（分钟）')).toHaveValue('15')
  await dialog.getByLabel('开启定时扫描').uncheck()
  await dialog.getByLabel('最少出现轮次').fill('4')
  await button('保存设置').click()
  await expect(page.locator('.di-schedule')).toContainText('已暂停')
  await button('立即扫描').click()
  await expect(page.locator('.di-empty')).toContainText('暂无达到门槛')
  await button('扫描设置').click()
  await dialog.getByLabel('最少出现轮次').fill('3')
  await button('保存设置').click()
  await expect(page.locator('.di-note')).toContainText('设置已更改')
  await button('立即扫描').click()
  await expect(page.locator('.di-item')).toHaveCount(1)
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: '深色', exact: true }).check()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await expect(page.getByRole('heading', { name: 'Recurring intents' })).toBeVisible()
  const fits = () => page.locator('.page.discovery').evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(await fits()).toBeLessThanOrEqual(1)
  await button('Scan settings').click()
  await expect(dialog.getByLabel('Minimum turns')).toHaveValue('3')
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await page.reload()
  await expect(page.locator('.di-schedule')).toContainText('Scheduled scans paused')
  expect(await fits()).toBeLessThanOrEqual(1)
})
