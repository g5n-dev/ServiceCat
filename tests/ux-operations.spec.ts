import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function workspace(page: Page) {
  const password = randomUUID()
  const slug = 'ux-' + password.slice(0, 8)
  const root = '/t/' + slug
  const api = root + '/api'
  const res = await page.request.post('/api/tenants', { data: { slug, name: '交互验收', password } })
  expect(res.ok()).toBeTruthy()
  async function post(path: string, data: unknown = {}) {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  await post('/auth/login', { name: 'admin', password })
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const open = (hash: string) => page.goto(root + '/studio#' + hash)
  async function pending(order: string, sandbox = false) {
    const { id } = await post('/sessions', {
      name: '访客' + order,
      agentId: 'mia',
      channel: 'phone',
      simulation: sandbox ? { delayMs: 0, fail: false, sandbox: { tools: {} } } : undefined,
    })
    await post('/sessions/' + id + '/messages', { text: '取消订单 ' + order })
    const job = (await state()).tasks.find((task) => task.sessionId === id)!
    expect(job.status).toBe('waiting_approval')
    return job
  }
  return { root, open, post, state, pending }
}

test('审批默认任务时新请求插队，确认框仍固定原订单，只批准原任务', async ({ page }) => {
  const { open, pending, state } = await workspace(page)
  const first = await pending('SC20260518')
  await open('executions?tab=approval')
  await button(page, '批准执行').click()
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText(first.sessionId)
  const second = await pending('SC20260519')
  await expect(page.locator('button.op-jobs').first()).toContainText(second.id)
  await expect(modal.locator('.op-confirm')).toContainText('访客SC20260518')
  await expect(modal.locator('.op-confirm')).toContainText('取消订单 SC20260518')
  await expect(modal.locator('.op-confirm')).not.toContainText('SC20260519')
  await expect(modal).toContainText(first.sessionId)
  await expect(modal).not.toContainText(second.sessionId)
  await button(page, '确认批准执行').click()
  await expect(page.locator('.op-detail')).toContainText('已完成')
  const after = await state()
  expect(after.tasks.find((t) => t.id === first.id)).toMatchObject({ status: 'completed', attempts: 1 })
  expect(after.tasks.find((t) => t.id === second.id)).toMatchObject({
    status: 'waiting_approval',
    attempts: 0,
  })
  await button(page, '查看下一项').click()
  await expect(page.locator('.op-detail')).toContainText(second.id)
})

test('同事取消待审批任务后，弹窗解释状态变化，不能再批准', async ({ page }) => {
  const { open, pending, post, state } = await workspace(page)
  const task = await pending('SC20260518')
  await open('executions/' + task.id)
  await button(page, '批准执行').click()
  await post('/tasks/' + task.id + '/cancel')
  await expect(button(page, '确认批准执行')).toBeDisabled()
  await expect(page.getByRole('dialog')).toContainText('已取消')
  await button(page, '返回').click()
  await expect(page.locator('.op-detail')).toContainText(task.id)
  expect((await state()).tasks[0]).toMatchObject({ status: 'cancelled', attempts: 0 })
})

test('审批连接器任务时能核对服务地址、请求方法和相对路径，取消确认后不执行', async ({ page }) => {
  const { open, pending, post, state } = await workspace(page)
  const before = await state()
  const secret = randomUUID()
  const endpoint = 'http://127.0.0.1:1/warehouse'
  await post('/connections', {
    id: 'inventory',
    kind: 'http',
    name: '库存系统',
    enabled: true,
    auth: 'bearer',
    secret,
    url: endpoint,
  })
  const id = 'warehouse.cancel'
  const path = '/orders/{{orderId}}/cancel'
  await post('/capabilities', {
    id,
    name: '申请订单取消',
    kind: 'http',
    description: '',
    connectionId: 'inventory',
    risk: 'high',
    enabled: true,
    method: 'POST',
    url: path,
    timeoutMs: 1000,
  })
  const agent = before.agents.find((s) => s.id === 'mia')!
  await post('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, id] })
  await post('/rules', { ...before.rules.find((r) => r.type === 'order.cancel'), capabilityId: id })
  const job = await pending('SC20260518')
  await open('executions/' + job.id)
  await button(page, '批准执行').click()
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText(endpoint)
  await expect(modal).toContainText(path)
  await expect(modal).toContainText('POST')
  await expect(modal.locator('.op-confirm')).toContainText('库存系统')
  await expect(modal.locator('.op-confirm-input .json')).toBeVisible()
  await expect(modal).not.toContainText(secret)
  await button(page, '返回').click()
  expect((await state()).tasks[0]).toMatchObject({ status: 'waiting_approval', attempts: 0 })
})

test('链路页回放不随其他客户的新消息改名，关闭后仍可查看最新链路', async ({ page }) => {
  const { open, pending } = await workspace(page)
  const first = await pending('SC20260518')
  await open('trace')
  await button(page, '会话回放').click()
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText(first.sessionId)
  await button(page, '下一步').click()
  const second = await pending('SC20260519')
  await expect(page.locator('.op-tools select').first()).toHaveValue(second.sessionId)
  await expect(modal).toContainText(first.sessionId)
  await expect(modal).not.toContainText(second.sessionId)
  await expect(modal.getByRole('slider')).toHaveValue('1')
  await page.keyboard.press('Escape')
  await button(page, '会话回放').click()
  await expect(modal).toContainText(second.sessionId)
  await expect(modal.getByRole('slider')).toHaveValue('0')
})

test('坐席确认结束时他人已结束会话，关闭失效确认并可重新定位到已结束列表', async ({ page, browser }) => {
  const { root, post } = await workspace(page)
  const credentials = { name: '接待员', password: randomUUID() }
  await post('/auth/users', { ...credentials, role: 'agent' })
  const { id } = await post('/sessions', { name: '会话交接', agentId: 'mia' })
  const desk = await browser.newPage()
  try {
    await desk.goto(root + '/studio')
    await desk.getByLabel('账户名', { exact: true }).fill(credentials.name)
    await desk.getByLabel('密码', { exact: true }).fill(credentials.password)
    await button(desk, '登录').click()
    await button(desk, '结束会话').click()
    await expect(desk.getByRole('dialog')).toContainText('会话交接')
    await post('/sessions/' + id + '/end')
    await expect(desk.locator('.sc-handover')).toContainText('会话已结束')
    await expect(desk.getByRole('dialog')).toHaveCount(0)
    await button(desk, '定位当前会话').click()
    await expect(button(desk, '已结束')).toHaveAttribute('aria-pressed', 'true')
    await expect(desk.locator('.sc-contact[aria-pressed=true]')).toContainText('会话交接')
  } finally {
    await desk.close()
  }
})

test('移动端列表和搜索不会把隐藏会话标为已读，打开后读回执生效，详情可关闭并返回', async ({ page }) => {
  const { open, post, state } = await workspace(page)
  const { id } = await post('/sessions', { name: '急件客户', agentId: 'mia' })
  await post('/sessions/' + id + '/takeover')
  const send = () => post('/sessions/' + id + '/messages', { role: 'user', text: '请检查急件' })
  await send()
  const unread = async () => (await state()).sessions.find((s) => s.id === id)?.unread
  expect(await unread()).toBe(1)
  await page.setViewportSize({ width: 375, height: 740 })
  await open('sessions')
  const item = page.locator('.session-item').filter({ hasText: '急件客户' })
  await page.getByLabel('搜索会话').fill('急件')
  await expect(item).toBeVisible()
  await expect(page.locator('.conversation')).not.toBeVisible()
  expect(await unread()).toBe(1)
  await item.click()
  await expect.poll(unread).toBe(0)
  await button(page, '运行状态').click()
  await expect(page.locator('.inspector')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.inspector')).toBeHidden()
  await button(page, '运行状态').click()
  await page.goBack()
  await expect(item).toBeVisible()
  await expect(page.locator('.inspector')).toBeHidden()
  await send()
  await expect(item.locator('em')).toHaveText('1')
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(page.locator('.conversation')).toBeVisible()
  await expect.poll(unread).toBe(0)
})

test('沙盒会话和审批明确标识模拟范围，确认后真实订单不变', async ({ page }) => {
  const { open, pending, state } = await workspace(page)
  const job = await pending('SC20260518', true)
  const initial = await state()
  await page.setViewportSize({ width: 375, height: 760 })
  await open('sessions')
  const item = page.locator('.session-item').filter({ hasText: job.input.orderId as string })
  await expect(item).toContainText('沙盒')
  await item.click()
  await expect(page.locator('.conversation-head').getByText('沙盒')).toBeInViewport()
  await page.locator('.approve').getByRole('button', { name: '查看任务' }).click()
  await button(page, '批准执行').click()
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText('沙盒')
  await expect(modal).not.toContainText('将修改或读取本地服务数据')
  await expect(modal.locator('.op-confirm')).toContainText('SC20260518')
  const parameters = modal.locator('.op-confirm-input')
  await expect(parameters.locator('.json')).toBeHidden()
  await parameters.getByText('输入参数', { exact: true }).click()
  await expect(parameters.locator('.json')).toBeVisible()
  await expect(parameters.locator('.json')).toContainText(job.id)
  await parameters.getByText('输入参数', { exact: true }).click()
  await expect(button(page, '确认批准执行')).toBeInViewport({ ratio: 1 })
  await button(page, '确认批准执行').click()
  await expect(page.locator('.op-detail')).toContainText('已完成')
  const final = await state()
  expect(final.orders).toEqual(initial.orders)
  expect(final.sessions[0].sandboxOrders?.find((o) => o.id === 'SC20260518')?.status).toBe('已取消')
})

test('评估状态切换和返回保留搜索与智能体，搜索内容不进入 URL 和历史记录', async ({ page }) => {
  const { open } = await workspace(page)
  await open('evaluations')
  const search = page.getByLabel('搜索语句或意图')
  const agent = page.getByLabel('筛选智能体')
  await search.fill('耳机保修')
  await agent.selectOption('mia')
  await page
    .locator('.op-tabs')
    .getByRole('button', { name: /未运行/ })
    .click()
  await expect(page).toHaveURL(/tab=idle/)
  await expect(search).toHaveValue('耳机保修')
  await expect(agent).toHaveValue('mia')
  await expect(page.locator('.op-example:not(.op-labels)')).toHaveCount(1)
  expect(decodeURI(page.url())).not.toContain('耳机保修')
  expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain('耳机保修')
  await search.fill('物流')
  await page.goBack()
  await expect(search).toHaveValue('耳机保修')
  await expect(agent).toHaveValue('mia')
  await page.goForward()
  await expect(search).toHaveValue('物流')
  await button(page, '运行全部测试').click()
  await expect(search).toHaveValue('')
  await expect(agent).toHaveValue('')
})
