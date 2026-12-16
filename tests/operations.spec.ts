import { test, expect } from '@playwright/test'
import type { State } from '../shared'

test('执行中心拒绝已发货订单的取消请求，关联链路并只读回放', async ({ page, request }) => {
  const state = async (): Promise<State> => (await request.get('/api/state')).json()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const id = (
    await (await request.post('/api/sessions', { data: { name: '回放验收', agentId: 'mia' } })).json()
  ).id
  try {
    await request.post('/api/sessions/' + id + '/messages', { data: { text: '取消订单 SC20260519' } })
    const job = (await state()).tasks.find((t) => t.sessionId === id)!
    await page.goto('/#executions/' + job.id)
    const detail = page.locator('.op-detail')
    await expect(detail).toContainText('待审批')
    await button('批准执行').click()
    await expect(page.getByRole('dialog')).toContainText('SC20260519')
    await button('确认批准执行').click()
    await expect(detail).toContainText('订单已发货或已关闭，无法取消。')
    await button('查看链路').click()
    await expect(page.locator('.op-event').filter({ hasText: 'execution.failed' })).toBeVisible()
    await expect(detail).toContainText('执行失败')
    await button('会话回放').click()
    const progress = page.getByRole('slider', { name: '回放进度' })
    await expect(progress).toHaveValue('0')
    await button('下一步').click()
    await expect(progress).toHaveValue('1')
    await button('播放').click()
    await expect(progress).not.toHaveValue('1')
    await button('暂停').click()
    await button('关闭').click()
    const after = await state()
    expect(after.tasks.filter((t) => t.sessionId === id)).toHaveLength(1)
    expect(after.tasks.find((t) => t.id === job.id)?.attempts).toBe(1)
    expect(after.orders?.find((t) => t.id === 'SC20260519')?.status).toBe('已发货')
  } finally {
    await request.post('/api/sessions/' + id + '/end', { data: {} })
  }
})

test('测试评估支持新增、试跑、回归失败、编辑修复和删除，且无业务副作用', async ({ page, request }) => {
  const state = async (): Promise<State> => (await request.get('/api/state')).json()
  const before = await state()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const text = '帮我查一下昨天的订单，测试编号 ' + Date.now()
  try {
    await page.goto('/#evaluations')
    await button('新增用例').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('用户输入').fill(text)
    await dialog.getByLabel('预期意图').selectOption('order.cancel')
    await button('试跑').click()
    await expect(dialog).toContainText('试跑未通过')
    await button('保存用例').click()
    const row = page.locator('.op-example').filter({ hasText: text })
    await expect(row).toContainText('未运行')
    await button('运行全部测试').click()
    await expect(row).toContainText('未通过')
    await button('编辑 ' + text).click()
    await dialog.getByLabel('预期意图').selectOption('order.query')
    await button('保存用例').click()
    await expect(dialog).not.toBeVisible()
    await button('运行全部测试').click()
    await expect(row).toContainText('已通过')
    await button('删除 ' + text).click()
    await button('确认删除').click()
    await expect(row).toHaveCount(0)
    const after = await state()
    expect(after.tasks.length).toBe(before.tasks.length)
    expect(after.orders).toEqual(before.orders)
  } finally {
    for (const e of (await state()).evaluations.filter((e) => e.text === text))
      await request.delete('/api/evaluations/' + e.id)
  }
})

test('桌面与手机的链路、任务和评估页面保持在可视宽度内', async ({ page }) => {
  for (const [width, height] of [
    [1366, 820],
    [390, 800],
  ]) {
    await page.setViewportSize({ width, height })
    for (const pageId of ['executions', 'trace', 'evaluations']) {
      await page.goto('/#' + pageId)
      await expect(
        page
          .locator({ executions: '.op-jobs', trace: '.op-event', evaluations: '.op-example' }[pageId]!)
          .first(),
      ).toBeVisible()
      expect(
        await page
          .locator('.op-page, .op-main, .op-rows, .op-detail')
          .evaluateAll((nodes) => nodes.every((el) => el.scrollWidth <= el.clientWidth + 1)),
      ).toBeTruthy()
    }
  }
})
