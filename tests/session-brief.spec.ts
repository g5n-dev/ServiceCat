import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

test('开场单号参与下一轮预演，比较审批与预取后可在独立沙盒验证', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const getState = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
  await page.goto(prefix + '/studio#sessions')
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await click('新建会话')
  const dialog = page.getByRole('dialog')
  await dialog.locator('.sb-create > summary').click()
  await dialog.getByLabel('内部备注').fill('  物流回访  ')
  await dialog.getByLabel('开场订单号').fill('_?')
  await expect(dialog.getByRole('button', { name: '开始会话' })).toBeDisabled()
  await dialog.getByLabel('开场订单号').fill('SC20260519')
  await dialog.locator('.sb-fields summary').click()
  await dialog.getByLabel(/order\.query/).check()
  await click('开始会话')
  await click('候选策略')
  const panel = page.locator('.sb-candidate')
  await expect(panel.locator('.sb-opening')).toContainText('物流回访')
  await expect(panel.getByLabel('开场订单号')).toHaveValue('SC20260519')
  await panel.locator('.sb-scope summary').click()
  const lookup = panel.locator('.sb-binding').filter({ hasText: 'order.query' })
  await expect(lookup).toContainText('order.query → order.query')
  await expect(panel.locator('.sb-binding').filter({ hasText: 'order.cancel' })).toHaveCount(0)
  await lookup.getByRole('button').click()
  await expect(panel.getByLabel('模拟下一句')).toHaveValue('订单')
  await panel.getByLabel('所有工具均需审批').check()
  await panel.getByLabel('禁用会话预取').check()
  await panel.getByLabel('模拟下一句').fill('查订单')
  await click('对比下一轮')
  await expect(panel.locator('.sb-result')).toContainText('执行计划有变化')
  const plans = panel.locator('.sb-plans')
  await expect(plans.first()).toContainText('SC20260519')
  await expect(plans.first()).toContainText('允许预取')
  await expect(plans.first().locator('.sb-call')).toContainText('无需审批')
  await expect(plans.last()).toContainText('不预取')
  await expect(plans.last().locator('.sb-call')).toContainText('需审批')
  const before = await getState()
  expect(before.tasks).toHaveLength(0)
  expect(before.sessions[0].messages).toHaveLength(0)
  expect(before.sessions[0].brief).toEqual({
    note: '物流回访',
    orderId: 'SC20260519',
    intents: ['order.query'],
  })
  await panel.getByLabel('最低置信度').fill('0.7')
  await expect(panel.locator('.sb-result')).toContainText('请重新试算')
  await click('用候选策略开启沙盒')
  await expect(page.locator('.conversation .tag.orange').filter({ hasText: '沙盒' })).toBeVisible()
  const after = await getState()
  const sandbox = after.sessions.find((s) => s.id !== before.sessions[0].id)!
  expect(sandbox.messages).toHaveLength(0)
  expect(sandbox.brief).toMatchObject({ reviewAll: true, disablePrefetch: true, minConfidence: 0.7 })
  expect(after.sessions.find((s) => s.id === before.sessions[0].id)?.brief).toEqual(before.sessions[0].brief)
  await page.locator('.composer textarea').fill('查订单')
  await page.locator('.composer textarea').press('Enter')
  await expect(page.locator('.approve')).toBeVisible()
})

test('手机上清空候选参数后从最后一个用户轮次继续，原会话背景不变', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const brief = { note: '老客户', disablePrefetch: true }
  const { id } = await (
    await page.request.post(api + '/sessions', { data: { agentId: 'mia', brief } })
  ).json()
  for (const text of ['查订单 SC20260519', '查订单 SC20260518']) {
    expect(
      (await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })).ok(),
    ).toBeTruthy()
  }
  await page.setViewportSize({ width: 360, height: 780 })
  await page.goto(prefix + '/studio#sessions/' + id)
  await page.locator('.conversation .ins-toggle').click()
  await page.locator('.ins-tabs').getByRole('button', { name: '候选策略' }).click()
  const panel = page.locator('.sb-candidate')
  await expect(panel.getByLabel('内部备注')).toHaveValue('老客户')
  await panel.getByRole('button', { name: '清空' }).click()
  await expect(panel.getByLabel('禁用会话预取')).not.toBeChecked()
  await expect(panel.getByLabel('内部备注')).toBeEmpty()
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await panel.getByRole('button', { name: '用候选策略开启沙盒' }).click()
  await expect(page.getByRole('button', { name: /沙盒 · 原轮次/ })).toBeVisible()
  const state: State = await (await page.request.get(api + '/state')).json()
  const source = state.sessions.find((s) => s.id === id)!
  const sandbox = state.sessions.find((s) => s.fork?.sessionId === id)!
  expect(source.brief).toEqual(brief)
  expect(sandbox.brief).toEqual({})
  expect(sandbox.fork?.messageId).toEqual(source.messages.findLast((m) => m.role === 'user')?.id)
})

test('English narrow inspector retains candidate edits across tabs and previews a blocked intent', async ({
  page,
}) => {
  const { prefix } = await newWorkspace(page)
  const { id } = await (
    await page.request.post(prefix + '/api/sessions', {
      data: { agentId: 'mia', brief: { intents: ['order.query'] } },
    })
  ).json()
  await page.goto(prefix + '/studio#sessions/' + id)
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 700 })
  await page.locator('.conversation .ins-toggle').click()
  const tab = page.locator('.ins-tabs').getByRole('button', { name: 'Candidate policy' })
  await tab.click()
  const panel = page.locator('.sb-candidate')
  await panel.getByLabel('Require approval for all tools').check()
  await panel.getByLabel('Simulate a message').fill('取消订单 SC20260518')
  await page.locator('.ins-tabs button').first().click()
  await tab.click()
  await expect(panel.getByLabel('Require approval for all tools')).toBeChecked()
  await panel.getByLabel('Simulate a message').press('Control+Enter')
  await expect(panel.locator('.sb-result')).toContainText('This intent is outside the session scope.')
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})
