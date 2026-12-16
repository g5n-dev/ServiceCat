import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { State } from '../shared'

test('轮次筛选证据、试跑和下钻，返回恢复事件与阅读位置，复制直链和按键翻轮', async ({ page, request }) => {
  const tag = randomUUID().slice(0, 8)
  const { id } = await (
    await request.post('/api/sessions', { data: { name: '试跑' + tag, agentId: 'mia' } })
  ).json()
  const state = async (): Promise<State> => (await request.get('/api/state')).json()
  const path = '/api/sessions/' + id
  try {
    const text = '查昨天的订单，没发货就取消，另外营业时间'
    for (const message of ['保修', text])
      expect((await request.post(path + '/messages', { data: { text: message } })).ok()).toBeTruthy()
    const before = await state()
    await page.goto('/studio#quality?tab=metrics')
    await page.getByLabel('搜索轮次').fill(id)
    await page.locator('.tm-item').filter({ hasText: text }).click()
    const dlg = page.getByRole('dialog')
    const button = (name: string) => dlg.getByRole('button', { name, exact: true })
    const link = page.url()
    await button('试跑当前规则').click()
    await expect(dlg.locator('.td-trial')).toContainText('意图顺序一致')
    await expect(dlg.locator('.td-trial-row')).toHaveCount(3)
    const after = await state()
    expect(before.tasks.length).toBe(after.tasks.length)
    expect(before.orders).toEqual(after.orders)
    await dlg.locator('.td-select').filter({ hasText: 'order.cancel' }).click()
    const timeline = dlg.locator('.tm-timeline')
    await expect(timeline).toContainText('等待审批')
    await expect(timeline).not.toContainText('任务完成')
    await dlg.locator('.td-scope').click()
    await dlg.getByRole('button', { name: /^全部事件/ }).click()
    const pane = dlg.locator('.td-evidence')
    const target = dlg.locator('.tm-step').last()
    await target.scrollIntoViewIfNeeded()
    const top = await pane.evaluate((el) => el.scrollTop)
    expect(top).toBeGreaterThan(0)
    await target.click()
    await expect(page.locator('.op-detail')).toBeVisible()
    await page.goBack()
    await expect(target).toBeFocused()
    await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBeGreaterThan(top - 3)
    await dlg.locator('.tm-node').first().getByRole('button', { name: '查看意图规则' }).click()
    await expect(page).toHaveURL(/#intents\//)
    await expect(page.getByRole('dialog', { name: '编辑意图' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page).toHaveURL(link)
    await expect(dlg.locator('.tm-copy')).toHaveText(text)
    await page.keyboard.press('ArrowLeft')
    await expect(dlg.locator('.tm-copy')).toHaveText('保修')
    await page.keyboard.press('ArrowRight')
    await expect(dlg.locator('.tm-copy')).toHaveText(text)
    await page.evaluate(() => {
      let copied = ''
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text: string) => {
            copied = text
          },
          readText: async () => copied,
        },
      })
    })
    await button('复制轮次链接').click()
    await expect(dlg.getByRole('status')).toContainText('页面链接已复制')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link)
    const fresh = await page.context().newPage()
    await fresh.goto(link)
    await expect(fresh.locator('.tm-copy')).toHaveText(text)
    await fresh.keyboard.press('Escape')
    await expect(fresh).toHaveURL('/studio#quality?tab=metrics')
    await fresh.close()
  } finally {
    const tasks = (await state()).tasks.filter((t) => t.sessionId === id && t.status === 'waiting_approval')
    for (const t of tasks) await request.post('/api/tasks/' + t.id + '/cancel', { data: {} })
    await request.post(path + '/end', { data: {} })
  }
})
