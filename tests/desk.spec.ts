import { randomBytes } from 'node:crypto'
import { test, expect } from '@playwright/test'
import type { Session } from '../shared'

test('同一浏览器的访客与坐席独立登录，接管后可双向回复并暂停、恢复、结束', async ({
  browser,
  request,
  baseURL,
}) => {
  const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
  const name = '坐席验收' + Date.now()
  const password = randomBytes(18).toString('base64url')
  const created = await request.post('/api/auth/users', { data: { name, password, role: 'agent' } })
  expect(created.ok()).toBeTruthy()
  const agent = await created.json()
  const customer = await context.newPage()
  const desk = await context.newPage()
  const button = (name: string) => desk.getByRole('button', { name, exact: true })
  let id = ''
  try {
    await customer.goto('/chat')
    await expect(customer.getByText(/管理入口|工作空间|模型接入/)).toHaveCount(0)
    await customer.getByRole('button', { name: '以访客身份咨询' }).click()
    await expect
      .poll(async () => (await (await customer.request.get('/api/client/auth/me')).json()).user?.role)
      .toBe('customer')
    await customer.getByLabel('输入消息').fill('请查订单 SC20260519')
    await customer.getByRole('button', { name: '发送', exact: true }).click()
    await expect(customer.locator('.portal-turn.assistant')).toContainText('已发货')
    id = (await (await customer.request.get('/api/client/state')).json()).sessions[0].id
    await desk.goto('/studio')
    await desk.getByLabel('账户名', { exact: true }).fill(name)
    await desk.getByLabel('密码', { exact: true }).fill(password)
    await button('登录').click()
    await expect(desk.getByText('客服工作台')).toBeVisible()
    await expect(desk.getByText(/管理入口|模型接入|版本发布|批准执行/)).toHaveCount(0)
    await desk.getByLabel('搜索会话').fill(id)
    await desk.locator('.sc-contact').click()
    await expect(desk.locator('.sc-task-panel')).toContainText('订单查询')
    await expect(customer.locator('.guest-turn-progress')).toHaveText('订单查询 · 已完成')
    await expect(desk.locator('.sc-history .guest-turn-progress')).toHaveText('订单查询 · 已完成')
    const guestSession = async () => {
      const state = await (await customer.request.get('/api/client/state')).json()
      return state.sessions.find((s: Session) => s.id === id) as Session
    }
    await button('人工接管').click()
    await expect.poll(async () => (await guestSession()).status).toBe('human')
    await customer.getByLabel('输入消息').fill('请确认送达时间')
    await customer.getByRole('button', { name: '发送', exact: true }).click()
    await expect(desk.locator('.sc-history')).toContainText('请确认送达时间')
    await desk.getByLabel('回复客户').fill('您好，我来为您确认。')
    await button('发送').click()
    await expect(customer.locator('.portal-turn.operator')).toContainText('您好，我来为您确认。')
    await expect.poll(async () => (await guestSession()).messages.at(-1)?.text).toBe('您好，我来为您确认。')
    expect((await guestSession()).messages.at(-1)?.role).toBe('operator')
    await button('暂停接待').click()
    await expect(desk.locator('.sc-handover')).toContainText('接待已暂停')
    await button('恢复 AI').click()
    await expect(desk.locator('.sc-handover')).toContainText('当前由智能客服接待')
    await button('结束会话').click()
    await button('确认结束').click()
    await expect.poll(async () => (await guestSession()).status).toBe('ended')
    await button('退出登录').click()
    await expect(desk.getByRole('heading', { name: '登录工作空间' })).toBeVisible()
    expect((await guestSession()).status).toBe('ended')
  } finally {
    await context.close()
    await request.put('/api/auth/users/' + agent.id, { data: { enabled: false } })
  }
})
