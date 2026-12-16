import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { Session, State } from '../shared'

test('卡片可跳转到关联任务、模板与链路，返回时保留筛选和草稿', async ({ page }) => {
  await page.goto('/studio#sessions/SC-8216')
  const input = page.locator('.composer textarea')
  const query = page.getByLabel('搜索会话')
  const channel = page.getByLabel('筛选渠道')
  await query.fill('林晓雨')
  await channel.selectOption('chat')
  await input.fill('草稿暂不提交')
  for (const [button, route] of [
    ['查看任务', 'executions/task-SC-8216'],
    ['当前模板', 'cards/'],
    ['执行链路', 'trace/SC-8216'],
  ]) {
    await page.locator('.session-related').getByRole('button', { name: button }).first().click()
    await expect(page).toHaveURL(new RegExp('#' + route))
    if (button === '查看任务') await page.getByRole('button', { name: '返回上一页' }).click()
    else await page.goBack()
    await expect(input).toHaveValue('草稿暂不提交')
    await expect(query).toHaveValue('林晓雨')
    await expect(channel).toHaveValue('chat')
  }
})

test('会话及接管身份隔离文字和附件，返回时恢复消息滚动位置', async ({ page, request }) => {
  async function create(): Promise<Session> {
    const response = await request.post('/api/sessions', {
      data: { agentId: 'mia', name: '返回测试' + randomUUID() },
    })
    expect(response.ok()).toBeTruthy()
    return response.json()
  }
  const a = await create(),
    b = await create()
  const path = '/api/sessions/' + a.id
  const input = page.locator('.composer textarea')
  const transcript = page.locator('.transcript')
  const name = '未发.txt'
  try {
    expect((await request.post(path + '/takeover', { data: {} })).ok()).toBeTruthy()
    for (let i = 0; i < 18; i++) await request.post(path + '/messages', { data: { text: '历史消息' + i } })
    expect((await request.post(path + '/resume', { data: {} })).ok()).toBeTruthy()
    await page.goto('/studio#sessions/' + a.id)
    await input.fill('客户模拟草稿')
    await page
      .locator('.composer input[type=file]')
      .setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('草稿') })
    await expect(page.locator('.composer')).toContainText(name)
    await transcript.evaluate((el) => (el.scrollTop = 50))
    await expect(page.getByRole('button', { name: '回到最新' })).toBeVisible()
    await page.locator('.session-item').filter({ hasText: b.name }).click()
    await expect(input).toHaveValue('')
    await expect(page.locator('.composer')).not.toContainText(name)
    await input.fill('另一位客户')
    await page.goBack()
    await expect(input).toHaveValue('客户模拟草稿')
    await expect(page.locator('.composer')).toContainText(name)
    await expect.poll(() => transcript.evaluate((el) => el.scrollTop)).toBeCloseTo(50, 0)
    await page.locator('.takeover').click()
    await expect(input).toHaveValue('')
    await expect(page.locator('.composer')).not.toContainText(name)
    await input.fill('人工回复草稿')
    const stale = await request.post(path + '/messages', {
      data: { text: '过期消息', expectedStatus: 'active' },
    })
    expect(stale.status()).toBe(409)
    await page.locator('.takeover').click()
    await expect(input).toHaveValue('客户模拟草稿')
    await page.locator('.session-item').filter({ hasText: b.name }).click()
    await expect(input).toHaveValue('另一位客户')
    const state: State = await (await request.get('/api/state')).json()
    expect(state.sessions.find((s) => s.id === a.id)?.messages).toHaveLength(18)
    expect(state.sessions.find((s) => s.id === b.id)?.messages).toHaveLength(0)
  } finally {
    for (const { id } of [a, b]) await request.post('/api/sessions/' + id + '/end', { data: {} })
  }
})
