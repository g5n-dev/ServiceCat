import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { defaultReleaseConfig } from '../release'
import { newWorkspace } from './commitFixture'

async function setup(page: Page, requireApproval = true) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio'
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(api + path, { data })
    expect(res.ok(), path + ' ' + res.status()).toBeTruthy()
    return res.json()
  }
  const initial: State = await (await page.request.get(api + '/state')).json()
  const { version } = await post('/quality/release/config', {
    ...defaultReleaseConfig,
    enabled: true,
    requireApproval,
  })
  const compare = (name: string) =>
    post('/quality/compare', { name, policy: { ...initial.policy, approval: 'all' } })
  const report = await compare('原始实验')
  const submit = (note: string) => post('/quality/release/submit', { reportId: report.id, note, version })
  return { studio, api, post, report, compare, submit, version }
}

test('从默认上线页核查详情时有新实验，返回后说明仍绑定原报告', async ({ page }) => {
  const { studio, report, compare } = await setup(page)
  await page.goto(studio + '#policies?tab=release')
  const experiment = page.getByLabel('候选实验')
  const note = page.getByLabel('上线说明')
  await expect(experiment).toHaveValue(report.id)
  await note.fill('只申请原始实验')
  await page.getByRole('button', { name: '实验详情', exact: true }).click()
  await expect(page.getByRole('heading', { name: '原始实验' })).toBeVisible()
  const newer = await compare('另一个人的实验')
  await expect(page.getByLabel('选择对照实验').locator('option[value="' + newer.id + '"]')).toHaveCount(1)
  await page.goBack()
  await expect(experiment.locator('option[value="' + newer.id + '"]')).toHaveCount(1)
  await expect(experiment).toHaveValue(report.id)
  await expect(note).toHaveValue('只申请原始实验')
  await page.getByRole('button', { name: '前往流程 · 指标观测' }).click()
  await expect(page).toHaveURL(studio + '#quality?tab=metrics')
  await page.getByRole('button', { name: '前往流程 · 发布上线' }).click()
  await expect(experiment).toHaveValue(report.id)
  await expect(note).toHaveValue('只申请原始实验')
  const response = page.waitForResponse((r) => r.url().endsWith('/quality/release/submit'))
  await page.getByRole('button', { name: '提交上线申请' }).click()
  expect(await (await response).json()).toMatchObject({ reportId: report.id, note: '只申请原始实验' })
})

test('查看已撤销的申请，经指标观测回到发布仍是该申请，不切换到同报告的新申请', async ({ page }) => {
  const { studio, submit, post } = await setup(page)
  const prior = await submit('旧申请')
  await post('/quality/release/cancel', { id: prior.id })
  const replacement = await submit('同一报告重新申请')
  const target = studio + '#policies/' + prior.id + '?tab=release'
  await page.goto(target)
  const reapply = page.getByRole('button', { name: '重新申请', exact: true })
  await expect(reapply).toBeVisible()
  await page.getByRole('button', { name: '前往流程 · 指标观测' }).click()
  await expect(page).toHaveURL(studio + '#quality?tab=metrics')
  await page.getByRole('button', { name: '前往流程 · 发布上线' }).click()
  await expect(page).toHaveURL(target)
  await expect(reapply).toBeVisible()
  await expect(page.locator('.rp-timeline')).toContainText('旧申请')
  const identity = page.locator('.rp-card h2 .rp-request-id')
  const current = page.locator('.rp-list [aria-current=true] .rp-request-id')
  await expect(identity).toHaveText('#' + prior.id.slice(0, 8))
  await expect(current).toHaveText('#' + prior.id.slice(0, 8))
  await expect(page.locator('.rp-experiment')).toContainText('原始实验')
  await expect(page.locator('.rp-experiment')).toContainText('#' + prior.reportId.slice(0, 6))
  await page
    .locator('.rp-list button')
    .filter({ hasText: '#' + replacement.id.slice(0, 8) })
    .click()
  await expect(identity).toHaveText('#' + replacement.id.slice(0, 8))
  await expect(current).toHaveText('#' + replacement.id.slice(0, 8))
  await expect(page.locator('.rp-timeline')).toContainText('同一报告重新申请')
  await page.goBack()
  await expect(identity).toHaveText('#' + prior.id.slice(0, 8))
  await page.getByRole('button', { name: '前往流程 · 指标观测' }).click()
  await page.getByRole('button', { name: '前往流程 · 调用调试' }).click()
  await expect(page).toHaveURL(studio + '#simulator?tab=phone')
  await page.getByRole('button', { name: '前往流程 · 发布上线' }).click()
  await expect(page).toHaveURL(target)
  await expect(reapply).toBeVisible()
})

test('审批核查实验后返回保留意见，原申请被替换时不沿用意见', async ({ page, browser, baseURL }) => {
  const { studio, api, submit, post, report } = await setup(page)
  const reviewer = { name: '独立审核', password: randomUUID() }
  await post('/auth/users', { role: 'admin', ...reviewer })
  const original = await submit('原申请')
  const reviewerContext = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
  try {
    const review = await reviewerContext.newPage()
    expect((await review.request.post(api + '/auth/login', { data: reviewer })).ok()).toBe(true)
    await review.goto(studio + '#policies/' + report.id + '?tab=release')
    const opinion = review.getByLabel('审批意见')
    await opinion.fill('只对原申请有效')
    await review.getByRole('button', { name: '实验详情', exact: true }).click()
    await expect(review.getByRole('heading', { name: '原始实验' })).toBeVisible()
    await review.goBack()
    await expect(opinion).toHaveValue('只对原申请有效')
    await post('/quality/release/cancel', { id: original.id })
    await submit('替代申请')
    await expect(review.locator('.rp-timeline')).toContainText('替代申请')
    await expect(opinion).toHaveValue('')
    await expect(review.getByRole('button', { name: '批准上线', exact: true })).toBeDisabled()
  } finally {
    await reviewerContext.close()
  }
})

test('确认上线期间撤销并重提，不会把旧确认框移到新申请', async ({ page }) => {
  const { studio, api, submit, post, report } = await setup(page, false)
  const first = await submit('第一次提交')
  await page.goto(studio + '#policies/' + report.id + '?tab=release')
  const confirm = page.getByRole('button', { name: '确认上线', exact: true })
  const dialog = page.getByRole('dialog', { name: '确认上线' })
  await confirm.click()
  await expect(dialog).toBeVisible()
  await post('/quality/release/cancel', { id: first.id })
  const second = await submit('更新上线说明后重新申请')
  await expect(page.locator('.rp-timeline')).toContainText('更新上线说明后重新申请')
  await expect(dialog).toHaveCount(0)
  await confirm.click()
  await expect(dialog.locator('.rp-request-id')).toHaveText('#' + second.id.slice(0, 8))
  await expect(dialog.locator('.rp-experiment')).toContainText('原始实验')
  const response = page.waitForResponse((r) => r.url().endsWith(api + '/quality/release/publish'))
  await dialog.getByRole('button', { name: '立即上线' }).click()
  expect(await (await response).json()).toMatchObject({ id: second.id, status: 'published' })
})

test('长实验名在窄屏审批与确认窗口中完整换行，申请编号可见', async ({ page }) => {
  const { studio, compare, post, version } = await setup(page, false)
  const name = '部署验证' + 'A'.repeat(76)
  const report = await compare(name)
  const item = await post('/quality/release/submit', { reportId: report.id, note: '核对测试批次', version })
  await page.setViewportSize({ width: 320, height: 680 })
  await page.goto(studio + '#policies/' + item.id + '?tab=release')
  const panel = page.locator('aside.rp-column')
  await expect(panel.locator('.rp-experiment bdi')).toHaveText(name)
  await expect(panel.locator('h2 .rp-request-id')).toHaveText('#' + item.id.slice(0, 8))
  await page.getByRole('button', { name: '确认上线', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '确认上线' })
  await expect(dialog.locator('.rp-experiment bdi')).toHaveText(name)
  await expect(dialog.locator('.rp-request-id')).toHaveText('#' + item.id.slice(0, 8))
  expect(
    await page
      .locator('.rp, .rp-experiment, .rp-card, .rp-list button, dialog[open]')
      .evaluateAll((nodes) =>
        nodes.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className),
      ),
  ).toEqual([])
})
