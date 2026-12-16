import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { State } from '../shared'

test('智能体主题约束保存后生效，主题外连续两轮分别提示边界和引导且不执行额外任务', async ({
  page,
  request,
}) => {
  const name = '主题验收' + randomUUID().slice(0, 8)
  const state = async (): Promise<State> => (await request.get('/api/state')).json()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const checkbox = dialog.getByRole('checkbox', { name: '订单查询', exact: true })
  const boundary = '目前仅支持{topic}。'
  const redirect = '请回到{topic}。'
  await page.goto('/studio#agents')
  await button('新建智能体').click()
  await dialog.getByLabel('名称', { exact: true }).fill(name)
  await dialog.getByRole('button', { name: /能力授权/ }).click()
  await dialog.getByRole('checkbox', { name: /订单查询/ }).check()
  await dialog.getByRole('checkbox', { name: /物流查询/ }).check()
  await button('主题约束').click()
  await dialog.getByRole('switch', { name: '启用主题约束' }).click()
  await expect(button('保存智能体')).toBeDisabled()
  await expect(dialog.getByRole('alert')).toContainText('请至少选择一个主题意图')
  await checkbox.check()
  await dialog.getByLabel('引导轮次', { exact: true }).fill('2')
  await dialog.getByLabel('边界话术', { exact: true }).fill(boundary)
  await dialog.getByLabel('引导话术', { exact: true }).fill(redirect)
  await expect(dialog.locator('.topic-preview')).toContainText('请回到订单查询。')
  const saved = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/agents'),
  )
  await button('保存智能体').click()
  expect((await saved).ok()).toBe(true)
  const agent = (await state()).agents.find((a) => a.name === name)!
  let sid = ''
  try {
    expect(agent.topic).toMatchObject({
      enabled: true,
      roots: ['order.query'],
      redirectAfter: 2,
      boundary,
      redirect,
    })
    await page.reload()
    const card = page.locator('.st-agent').filter({ hasText: name })
    await expect(card).toContainText('订单查询')
    await card.getByRole('button', { name: '配置', exact: true }).click()
    await button('主题约束').click()
    await expect(checkbox).toBeChecked()
    await expect(dialog.getByLabel('引导话术', { exact: true })).toHaveValue(redirect)
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await page.goto('/studio#sessions')
    await button('新建会话').click()
    await dialog.getByLabel('接待智能体').selectOption(agent.id)
    await dialog.getByLabel('访客名称').fill(name)
    const created = page.waitForResponse('**/api/sessions')
    await button('开始会话').click()
    sid = (await (await created).json()).id
    await expect(page.locator('.conversation-head h2')).toHaveText(name)
    for (const [text, reply] of [
      ['查订单 SC20260519', '已发货'],
      ['查物流 SC20260519', '目前仅支持订单查询。'],
      ['快递到哪了', '请回到订单查询。'],
    ]) {
      const delivered = page.waitForResponse('**/api/sessions/' + sid + '/messages')
      await page.locator('.composer textarea').fill(text)
      await button('发送').click()
      expect((await delivered).ok()).toBe(true)
      await expect(page.locator('.transcript')).toContainText(reply)
    }
    expect((await state()).tasks.filter((t) => t.sessionId === sid).map((t) => t.capabilityId)).toEqual([
      'order.query',
    ])
  } finally {
    if (sid) await request.post('/api/sessions/' + sid + '/end', { data: {} })
    await request.delete('/api/agents/' + agent.id)
  }
})
