import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'

async function openSource(page: Page, prompt: string) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/sessions'
  const { id } = await (await page.request.post(api, { data: { agentId: 'mia' } })).json()
  expect(
    (await page.request.post(api + '/' + id + '/messages', { data: { text: prompt } })).ok(),
  ).toBeTruthy()
  await page.goto(prefix + '/studio#quality?tab=training')
  const form = page.locator('.ta-form')
  await expect(form.locator('.tq-add')).toHaveCount(0)
  await form.getByRole('button', { name: '选择会话轮次' }).click()
  await page.locator('.ta-turn').filter({ hasText: prompt }).click()
  await form.getByRole('button', { name: '添加任务评测' }).click()
  const review = form.getByRole('region', { name: '任务评测' })
  await expect(review.getByLabel('任务目标')).toHaveValue(prompt)
  return { form, review }
}

test('任务评测从意图点选预期工具，手动确认终态后才能通过，证据随记录查阅和独立导出', async ({ page }) => {
  const { form, review } = await openSource(page, '查订单 SC20260518')
  const button = (name: string) => review.getByRole('button', { name, exact: true })
  const verdict = review.locator('header [role=status]')
  const expected = review.getByRole('group', { name: '预期终态' })
  const observed = review.getByRole('group', { name: '实际终态' })
  await expect(review.locator('ol')).toHaveCount(0)
  await expect(button('无需工具')).toHaveAttribute('aria-pressed', 'false')
  await expect(review.locator('.tq-time')).toHaveText('Tvoice —')
  await expect(review.locator('.tq-jobs')).toContainText('order.query')
  await button('order.query').click()
  await expected.getByRole('button', { name: '已解决' }).click()
  await expect(observed.getByRole('button', { name: '未核实' })).toHaveAttribute('aria-pressed', 'true')
  await expect(verdict).toHaveText('未核实')
  await observed.getByRole('button', { name: '未解决' }).click()
  await expect(verdict).toHaveText('未通过')
  await observed.getByRole('button', { name: '已解决' }).click()
  await expect(verdict).toHaveText('通过')
  const extra = review.getByLabel('自定义工具 ID')
  await extra.fill('delivery.read')
  await extra.press('Enter')
  await expect(verdict).toHaveText('未通过')
  await button('前移工具 2').click()
  await expect(button('后移工具 1')).toBeFocused()
  await expect(review.locator('ol li > span')).toHaveText(['1. delivery.read', '2. order.query'])
  await button('移除工具 1').click()
  await expect(verdict).toHaveText('通过')
  await form.getByLabel('标准答案', { exact: true }).fill('订单状态已更新')
  const saving = page.waitForResponse(
    (r) => r.url().endsWith('/api/training') && r.request().method() === 'POST',
  )
  await form.getByRole('button', { name: '保存标注', exact: true }).click()
  const result = await saving
  expect(result.request().postDataJSON().input).not.toHaveProperty('taskEvidence')
  const saved = await result.json()
  expect(saved.taskEvidence.verdict).toBe('pass')
  await page.getByRole('button', { name: /记录与导出/ }).click()
  await page.locator('.ta-summary').click()
  const detail = page.getByRole('dialog', { name: '标注详情' })
  await expect(detail.locator('.tq-review')).toContainText('order.query')
  await detail.locator('.tq-jobs summary').click()
  await expect(detail.locator('.tq-jobs code')).toContainText(saved.taskEvidence.turns[0].tools[0].id)
  await page.keyboard.press('Escape')
  await page.getByLabel('导出格式').selectOption('task')
  await page.getByRole('button', { name: '全选', exact: true }).click()
  await page.getByRole('button', { name: '预览导出' }).click()
  const preview = page.getByRole('dialog', { name: '预览导出' }).locator('pre')
  await expect(preview).toBeVisible()
  expect(JSON.parse(await preview.innerText())).toEqual({
    source: saved.source,
    task: saved.task,
    taskEvidence: saved.taskEvidence,
  })
})

test('任务评测窄屏支持明确无需工具、手填终态和二次确认移除', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 770 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const { review, form } = await openSource(page, '订单编号还需要发吗')
  await review.getByRole('button', { name: '无需工具' }).click()
  for (const name of ['预期终态', '实际终态']) {
    await review.getByRole('group', { name }).getByRole('button', { name: '自定义' }).click()
    await review.getByLabel('自定义' + name).fill('待补充编号')
  }
  await expect(review.locator('.tq-trace .tq-judgment').last()).toHaveText('通过')
  await review.getByLabel('自定义工具 ID').fill('a'.repeat(120))
  await review.getByRole('button', { name: '添加预期工具' }).click()
  expect(await review.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await expect(review).toHaveCSS('animation-name', 'none')
  await review.getByRole('button', { name: '移除任务评测' }).click()
  await review.getByRole('button', { name: '确认移除任务评测' }).click()
  await expect(review).toHaveCount(0)
  await expect(form.locator('.tq-add')).toBeVisible()
})
