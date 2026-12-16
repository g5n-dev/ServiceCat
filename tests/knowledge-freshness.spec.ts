import { join } from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import type { LibraryView, SearchExplanation } from '../knowledge'
import { newWorkspace } from './commitFixture'

const archived = Date.now() - 72 * 86400000 - 197
const title = '冰箱保鲜温度'
async function shot(page: Page, name: string) {
  const dir = process.env.SERVICECAT_FRESH_SHOTS
  if (dir) await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
}

async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/knowledge'
  const save = async (id: string, publish: boolean, at?: number) => {
    const response = await page.request.put(api + '/tenant/documents/' + id, {
      data: {
        title: id === 'old' ? title : title + (id === 'fresh' ? '指南' : '建议'),
        keywords: ['冰箱保鲜'],
        content: '冰箱保鲜设置为四度。',
        sourceUpdatedAt: at,
        reviewAfterDays: 30,
        publish,
      },
    })
    expect(response.ok()).toBeTruthy()
  }
  await save('old', true, archived)
  await save('fresh', true)
  await save('draft', false, archived)
  const read = async (): Promise<LibraryView> => (await page.request.get(api)).json()
  await page.goto(prefix + '/studio#knowledge')
  const row = page.locator('button.kb-grid').filter({ has: page.getByText(title, { exact: true }) })
  await expect(row).toContainText('到期复核')
  const dialog = page.getByRole('dialog', { name: '编辑知识' })
  const period = dialog.getByLabel('复核周期（天）')
  const date = dialog.getByLabel('来源更新日期')
  const draft = dialog.getByRole('button', { name: '保存草稿' })
  return { row, dialog, period, date, draft, read }
}

test('保留来源毫秒时间，待复核筛选和降权只看已发布正文', async ({ page }) => {
  const { row, dialog, draft, date, period, read } = await setup(page)
  await page.getByRole('button', { name: '到期复核', exact: true }).click()
  await expect(page.locator('button.kb-grid')).toHaveCount(1)
  await row.click()
  await expect(period).toHaveValue('30')
  await dialog.getByLabel('知识分类').fill('冷藏')
  await draft.click()
  await expect(row).toContainText('有新草稿')
  expect((await read()).tenant.find((r) => r.id === 'old')?.sourceUpdatedAt).toBe(archived)
  await row.click()
  await expect(dialog.getByRole('button', { name: '确认内容仍有效' })).toBeDisabled()
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
  await date.fill(yesterday)
  await period.fill('3651')
  await expect(draft).toBeDisabled()
  await period.fill('90')
  await dialog.getByLabel('知识正文').fill('草稿未发布，建议冷藏温度设置在二到四度。')
  await shot(page, 'fresh-editor')
  await draft.click()
  await expect(dialog).toHaveCount(0)
  await expect(row).toContainText('到期复核')
  const old = (await read()).tenant.find((r) => r.id === 'old')!
  expect(old.reviewAfterDays).toBe(90)
  expect(old.sourceUpdatedAt).toBe(
    await page.evaluate((day) => new Date(day + 'T00:00:00').getTime(), yesterday),
  )
  expect(old.live).toMatchObject({ reviewAfterDays: 30, sourceUpdatedAt: archived })
  await page.locator('.kb-tabs').getByRole('button', { name: '检索测试' }).click()
  await page.getByLabel('模拟问题').fill('冰箱保鲜')
  const search = page.waitForResponse((r) => r.url().endsWith('/knowledge/search'))
  await page.getByRole('button', { name: '检索', exact: true }).click()
  const { hits: results }: SearchExplanation = await (await search).json()
  const hit = results.find((r) => r.id === 'old')!
  expect(results[0].id).toBe('fresh')
  expect(hit).toMatchObject({
    freshnessPenalty: 4,
    freshnessDays: 72,
    reviewAfterDays: 30,
    sourceUpdatedAt: archived,
  })
  expect(results.some((r) => r.id === 'draft')).toBe(false)
  const panel = page.locator('.kb-hit').filter({ has: page.getByText(title, { exact: true }) })
  await expect(panel).toContainText('排序分 ' + hit.rankScore)
  await expect(panel).toContainText('鲜度降权 4')
  await expect(panel).toContainText('72 / 30 天')
  await expect(panel).not.toContainText('草稿未发布')
  await shot(page, 'fresh-hits')
})

test('复核仅提交未编辑的线上版本指纹，成功后重新计时并保留原始时间', async ({ page }) => {
  const { row, dialog, period, read } = await setup(page)
  const original = (await read()).tenant.find((r) => r.id === 'old')!
  await row.click()
  const verify = dialog.getByRole('button', { name: '确认内容仍有效' })
  await expect(verify).toBeEnabled()
  await period.fill('31')
  await expect(verify).toBeDisabled()
  await period.fill('30')
  await expect(verify).toBeEnabled()
  await verify.scrollIntoViewIfNeeded()
  await shot(page, 'fresh-verify')
  const response = page.waitForResponse((r) => r.url().endsWith('/knowledge/tenant/documents/old/verify'))
  await verify.click()
  const saved = await response
  expect(saved.ok()).toBe(true)
  expect(saved.request().postDataJSON()).toEqual({ revision: original.revision })
  const { verifiedAt } = await saved.json()
  expect(verifiedAt).toBeGreaterThan(archived)
  await expect(dialog).toHaveCount(0)
  await expect(row).not.toContainText('到期复核')
  expect((await read()).tenant.find((r) => r.id === 'old')).toMatchObject({
    sourceUpdatedAt: archived,
    verifiedAt,
    freshnessAt: verifiedAt,
    publishedAt: original.publishedAt,
  })
  await row.click()
  await expect(dialog).toContainText('上次复核')
  await expect(verify).toHaveCount(0)
})

test('英文 320px 窄屏复核筛选和日期设置不溢出', async ({ page }) => {
  const { row } = await setup(page)
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await page.getByRole('button', { name: 'Review due', exact: true }).click()
  await expect(row).toContainText('Review due')
  await row.click()
  const modal = page.getByRole('dialog')
  await expect(modal.getByLabel('Review interval (days)')).toHaveValue('30')
  await modal.getByLabel('Source update date').scrollIntoViewIfNeeded()
  await shot(page, 'fresh-mobile')
  for (const el of [modal, page.locator('.kb-index')])
    expect(await el.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
})
