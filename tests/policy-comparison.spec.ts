import { test, expect, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { State } from '../shared'
import type { Comparison } from '../quality'

async function workspace(page: Page) {
  const slug = 'cmp-' + randomUUID().slice(0, 8)
  const root = '/t/' + slug
  const password = randomUUID()
  const tenant = await page.request.post('/api/tenants', { data: { slug, name: '评测隔离空间', password } })
  expect(tenant.ok()).toBeTruthy()
  const login = await page.request.post(root + '/api/auth/login', { data: { name: 'admin', password } })
  expect(login.ok()).toBeTruthy()
  const state = async () => (await (await page.request.get(root + '/api/state')).json()) as State
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  async function compare(action = '运行对比') {
    const response = page.waitForResponse((r) => r.url().endsWith('/api/quality/compare'))
    await button(action).click()
    const res = await response
    expect(res.ok()).toBeTruthy()
    await expect(page.locator('.pc-summary')).toBeVisible()
    return (await res.json()) as Comparison
  }
  return { root, button, compare, state }
}

test('策略管理带入草稿，定位回退用例，拒绝过期报告，再评测应用并保留原策略备份', async ({ page }) => {
  const { root, button, state, compare } = await workspace(page)
  const original = await state()
  const apply = button('应用候选策略')
  await page.goto(root + '/studio#policies')
  await page.getByLabel('最低置信度').fill('1')
  await button('对比评测').click()
  await expect(page).toHaveURL(root + '/studio#quality?tab=policy')
  await expect(page.getByLabel('最低置信度')).toHaveValue('1')
  const failed = await compare()
  expect(failed.regressed).toBeGreaterThan(0)
  await expect(apply).toBeDisabled()
  await page.getByLabel('筛选评测结果').selectOption('regressed')
  await expect(page.locator('.pc-case')).toHaveCount(failed.regressed)
  await page.locator('.pc-case-head').first().click()
  await expect(page.locator('.pc-outcome')).toHaveCount(2)
  await expect(page.locator('.pc-outcome').last()).toContainText('意图得分未达到策略阈值')
  await button('查看测试用例').click()
  await expect(page.getByRole('dialog', { name: '编辑测试用例' })).toBeVisible()
  await page.goBack()
  await expect(page.getByLabel('筛选评测结果')).toHaveValue('regressed')
  await expect(button('查看测试用例')).toBeVisible()
  await button('重置').click()
  await page.getByRole('combobox', { name: '审批方式' }).selectOption('all')
  const passed = await compare()
  expect(passed.next.passed).toBe(passed.total)
  expect(passed.next.approval).toBeGreaterThan(passed.live.approval)
  await expect(apply).toBeEnabled()
  await page.getByLabel('失败重试').fill('3')
  await expect(apply).toBeDisabled()
  await page.getByLabel('失败重试').fill(String(original.policy.retries))
  await apply.click()
  const modified = await page.request.post(root + '/api/evaluations', {
    data: { ...original.evaluations[0], id: randomUUID() },
  })
  expect(modified.ok()).toBeTruthy()
  await button('确认应用').click()
  await expect(page.getByRole('alert')).toContainText('请重新评测')
  await expect(apply).toBeDisabled()
  expect((await state()).policy).toEqual(original.policy)
  await button('评测历史').click()
  await page.locator('.pc-history summary').first().click()
  const retry = await compare('用此参数重评')
  expect(retry.total).toBe(passed.total + 1)
  await apply.click()
  await button('确认应用').click()
  await expect(page.locator('.pc-safe')).toContainText('已应用并自动备份')
  const after = await state()
  expect(after.policy.approval).toBe('all')
  expect(after.versions[0].policy).toEqual(original.policy)
  expect(after.policyReports?.[0].appliedAt).toBeTruthy()
  expect(after.tasks).toEqual(original.tasks)
  await page.reload()
  await button('评测历史').click()
  await expect(page.locator('.pc-history').first()).toContainText('已应用')
})

test('320px 策略评测可打开 Badcase 和切换英文，表单、结果与历史均可操作', async ({ page }) => {
  const { root, state, button, compare } = await workspace(page)
  const original = await state()
  const item = {
    agentId: original.agents[0].id,
    text: '希望找人工客服',
    expected: 'human.transfer',
    cause: 'intent',
    status: 'open',
    owner: '',
    notes: '',
    outcome: '',
  }
  const res = await page.request.post(root + '/api/badcases', { data: item })
  expect(res.ok()).toBeTruthy()
  const badcase = await res.json()
  await page.setViewportSize({ width: 320, height: 650 })
  await page.goto(root + '/studio#quality?tab=policy')
  const fits = async () =>
    expect(
      await page
        .locator('.pc-page,.pc-page .panel,.pc-case,dialog[open]')
        .evaluateAll((nodes) => nodes.every((el) => el.scrollWidth <= el.clientWidth + 1)),
    ).toBe(true)
  await page.getByRole('switch', { name: '允许预测' }).click()
  const report = await compare()
  expect(report.next.predictions).toBe(0)
  expect(report.rows.some((r) => r.source === 'badcase' && r.id === badcase.id)).toBeTruthy()
  await page.getByRole('searchbox', { name: '搜索语句或意图' }).fill(item.text)
  await page.locator('.pc-case-head').click()
  await fits()
  await button('查看 Badcase').click()
  await expect(page).toHaveURL(root + '/studio#quality/' + badcase.id + '?tab=cases')
  await expect(page.getByRole('dialog')).toContainText(item.text)
  await page.goBack()
  await button('外观与语言').click()
  await page.getByRole('radio', { name: 'English' }).check()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: 'Candidate policy' })).toBeVisible()
  await expect(button('View case')).toBeVisible()
  await fits()
  await button('Comparison history').click()
  await page.locator('.pc-history summary').first().click()
  await expect(button('Rerun with these settings')).toBeVisible()
  await fits()
})
