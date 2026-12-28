import { expect, test } from '@playwright/test'
import type { State } from '../shared'
import { buildTurns } from '../turns'
import { newWorkspace } from './commitFixture'

test('只续接原审批的轮次可双向定位，回看任务后保留筛选，审批不重复', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const name = '跨轮审批访客'
  const created = await page.request.post(api + '/sessions', { data: { name, agentId: 'mia' } })
  expect(created.ok()).toBeTruthy()
  const { id } = await created.json()
  const first = '查订单 SC20260518，没发货就取消'
  const second = '继续取消订单'
  for (const text of [first, second, '你好']) {
    const sent = await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })
    expect(sent.ok()).toBeTruthy()
  }
  const before = await state()
  const [, resume, source] = buildTurns(before)
  expect(resume.input.caseInfo?.continuedFrom).toBe(source.input.id)
  expect(resume.intents).toHaveLength(0)
  expect(resume.jobs).toHaveLength(0)
  expect(source.jobs).toHaveLength(2)
  const task = source.jobs.find((j) => j.capabilityId === 'order.cancel')!
  expect(resume.input.caseInfo?.continuedIntentIds).toEqual([task.intentId])
  expect(task).toMatchObject({ status: 'waiting_approval', attempts: 0 })
  await page.goto(prefix + '/studio#quality?tab=metrics')
  const search = page.getByLabel('搜索轮次')
  const linked = page.getByRole('button', { name: /跨轮衔接/ })
  await search.fill(name)
  await linked.click()
  const rows = page.locator('.tm-item')
  await expect(rows).toHaveCount(2)
  const follow = rows.filter({ hasText: second })
  await expect(follow.locator('.tm-decision')).toContainText('续接 · 轮次 1')
  await search.fill(second)
  await expect(rows).toHaveCount(1)
  await follow.click()
  const dialog = page.getByRole('dialog')
  const prompt = dialog.locator('.tm-copy')
  await expect(prompt).toHaveText(second)
  await expect(dialog.locator('.tm-node')).toHaveCount(0)
  await expect(dialog.locator('.tm-meta')).toContainText('SC20260518')
  await expect(dialog.locator('.tm-job')).toHaveCount(1)
  await expect(dialog.locator('.tm-job')).toContainText('待审批')
  await dialog.locator('.tm-job').click()
  await expect(page).toHaveURL(prefix + '/studio#executions/' + task.id)
  await page.goBack()
  await expect(prompt).toHaveText(second)
  await dialog.getByRole('button', { name: /查看原轮 · 轮次 1/ }).click()
  await expect(prompt).toHaveText(first)
  await expect(dialog.locator('.tm-node .tm-job')).toHaveCount(2)
  await page.setViewportSize({ width: 320, height: 690 })
  await dialog.getByRole('button', { name: /查看续接 · 轮次 2/ }).click()
  await expect(prompt).toHaveText(second)
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await expect(search).toHaveValue(second)
  await expect(linked).toHaveAttribute('aria-pressed', 'true')
  await page.goForward()
  await expect(prompt).toHaveText(second)
  await page.goBack()
  await expect(rows).toHaveCount(1)
  expect((await state()).tasks).toEqual(before.tasks)
})
