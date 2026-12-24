import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'

test('按原话核对语音和意图消歧，详情不泄漏备选全文，不会误建审批', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const { id } = await (
    await page.request.post(api + '/sessions', { data: { agentId: 'mia', channel: 'voice' } })
  ).json()
  for (const data of [
    {
      text: '取消订单 SC20260519',
      recognition: { confidence: 0.55, alternatives: [{ text: '不要保存备选' }] },
    },
    { text: '订单 SC20260519 取消或者申请退款' },
  ])
    expect((await page.request.post(api + '/sessions/' + id + '/messages', { data })).ok()).toBeTruthy()
  await page.goto(prefix + '/studio#quality?tab=metrics')
  const open = (text: string) => page.locator('.tm-item').filter({ hasText: text }).click()
  const decision = page.getByRole('region', { name: '识别与意图消歧' })
  await open('取消订单 SC20260519')
  await expect(decision).toContainText('转写分数偏低')
  await expect(decision).toContainText('55%')
  await expect(decision).not.toContainText('不要保存备选')
  await page.keyboard.press('Escape')
  await open('取消或者申请退款')
  await expect(decision).toContainText('多项业务待选择')
  await expect(decision).toContainText('order.cancel / order.refund')
  await expect(decision).not.toContainText('55%')
  expect((await (await page.request.get(api + '/state')).json()).tasks).toEqual([])
})
