import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { State } from '../shared'

test('坐席在实时列表、人工接管和窄屏任务中能区分沙盒与普通会话', async ({ page, request }) => {
  const slug = 'desk-' + randomUUID().slice(0, 8)
  const password = randomUUID()
  const prefix = '/t/' + slug
  const api = prefix + '/api'
  expect(
    (await request.post('/api/tenants', { data: { slug, name: '坐席沙盒验收', password } })).status(),
  ).toBe(201)
  const post = async (path: string, data: object) => {
    const response = await request.post(api + path, { data })
    expect(response.ok(), await response.text()).toBeTruthy()
    return response.json()
  }
  await post('/auth/login', { name: 'admin', password })
  const agent = { name: '接待员', password: randomUUID(), role: 'agent' }
  await post('/auth/users', agent)
  const create = async (name: string, sandbox = false) => {
    const { id } = await post('/sessions', {
      channel: 'phone',
      agentId: 'mia',
      name,
      simulation: {
        delayMs: 0,
        fail: false,
        sandbox: sandbox ? { tools: {}, model: 'fixture-private-reply' } : undefined,
      },
    })
    await post('/sessions/' + id + '/messages', { text: '查订单 SC20260519' })
    return id
  }
  await create('普通来电')
  await page.goto(prefix + '/studio')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const tag = (selector: string) => page.locator(selector).getByText('沙盒', { exact: true })
  await page.getByLabel('账户名', { exact: true }).fill(agent.name)
  await page.getByLabel('密码', { exact: true }).fill(agent.password)
  await button('登录').click()
  await expect(page.locator('.sc-ticket-title')).toContainText('普通来电')
  await expect(tag('.sc-contact')).toHaveCount(0)
  const id = await create('演练来电', true)
  const sample = page.locator('.sc-contact').filter({ hasText: '演练来电' })
  await expect(tag('.sc-contact')).toHaveCount(1)
  await expect(sample).toContainText('沙盒')
  await sample.click()
  await expect(tag('.sc-ticket-title')).toBeVisible()
  await expect(tag('.sc-task-panel .sc-job')).toBeVisible()
  await button('人工接管').click()
  await page.getByLabel('回复客户').fill('已接手演练')
  await button('发送').click()
  await expect(page.locator('.sc-history')).toContainText('已接手演练')
  await expect(tag('.sc-ticket-title')).toBeVisible()
  const state: State = await (await page.request.get(api + '/state')).json()
  expect(state.sessions.find((s) => s.id === id)).toMatchObject({ sandbox: true, status: 'human' })
  expect(JSON.stringify(state)).not.toContain('fixture-private-reply')
  await page.setViewportSize({ width: 375, height: 800 })
  await page.reload()
  await sample.click()
  await expect(tag('.sc-ticket-title')).toBeInViewport()
  await button('关联任务').click()
  await expect(tag('.sc-task-dialog .sc-job')).toBeVisible()
  await page.keyboard.press('Escape')
  await button('结束会话').click()
  await expect(page.getByRole('dialog', { name: '结束会话' })).toContainText('沙盒')
  await button('确认结束').click()
  await expect(page.locator('.sc-handover')).toContainText('会话已结束')
  await button('返回会话列表').click()
  await button('接待中').click()
  await page.locator('.sc-contact').filter({ hasText: '普通来电' }).click()
  await expect(tag('.sc-ticket-title')).toHaveCount(0)
  await expect(button('人工接管')).toBeVisible()
})
