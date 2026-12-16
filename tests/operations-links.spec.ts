import { test, expect, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { State } from '../shared'

async function scenario(request: APIRequestContext, message: string) {
  const name = '链路' + randomUUID().slice(0, 6)
  const session = await (await request.post('/api/sessions', { data: { agentId: 'mia', name } })).json()
  const path = '/api/sessions/' + session.id
  await request.post(path + '/messages', { data: { text: message } })
  const state: State = await (await request.get('/api/state')).json()
  const job = state.tasks.find((t) => t.sessionId === session.id)!
  return { job, name, session, path, events: state.events.filter((e) => e.taskId === job.id) }
}

test('从筛选后的任务定位事件，前进后退与刷新保持详情，分享只含公开标识', async ({ page, request }) => {
  const { job, name, events, path, session } = await scenario(request, '订单查询 SC20260519')
  try {
    const event = events.find((e) => e.type === 'execution.created')!
    await page.goto('/studio#executions?tab=done')
    const search = page.getByLabel('搜索客户、订单号或任务 ID')
    const detail = page.locator('.op-detail')
    await search.fill(name)
    await page.getByLabel('筛选能力').selectOption('order.query')
    await page.locator('.op-jobs.op-selectable').filter({ hasText: name }).click()
    await expect(page).toHaveURL(new RegExp('executions/' + job.id))
    await expect(detail).toContainText(job.id)
    expect(decodeURI(page.url())).not.toContain(name)
    expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain(name)
    await detail.getByText('查看链路').click()
    await page.locator('.op-event.op-selectable').filter({ hasText: 'execution.created' }).click()
    await expect(detail).toContainText(event.id)
    const deep = page.url()
    expect(deep).toContain('event=' + event.id)
    await detail.getByText('查看任务').click()
    await expect(detail).toContainText(job.id)
    await page.getByRole('button', { name: '返回上一页', exact: true }).click()
    await expect(detail).toContainText(event.id)
    await page.goBack()
    await expect(detail).toContainText('任务完成')
    await page.goBack()
    await expect(search).toHaveValue(name)
    await expect(page.getByLabel('筛选能力')).toHaveValue('order.query')
    await expect(detail).toContainText(job.id)
    await page.goForward()
    await page.goForward()
    await expect(page).toHaveURL(deep)
    await page.reload()
    await expect(detail).toContainText(event.id)
    await detail.getByText('仅看此链路').click()
    await expect(detail).toContainText(event.id)
    await expect(page.getByLabel('选择会话')).toHaveValue(session.id)
    await page.getByLabel('事件、参数或 ID').fill('创建任务')
    await detail.getByText('查看任务').click()
    await expect(detail).toContainText(job.id)
    await page.goBack()
    await expect(page.getByLabel('事件、参数或 ID')).toHaveValue('创建任务')
    await expect(detail).toContainText(event.id)
  } finally {
    await request.post(path + '/end', { data: {} })
  }
})

test('审批列表状态变更后保留原详情并允许重新定位，不会误选下一任务', async ({ page, request }) => {
  const { job, path, name } = await scenario(request, '取消订单 SC20260519')
  try {
    await page.goto('/studio#executions?tab=approval')
    await page.getByLabel('搜索客户、订单号或任务 ID').fill(name)
    const detail = page.locator('.op-detail')
    await detail.getByText('取消任务').click()
    await page.getByRole('dialog').getByText('确认取消任务').click()
    await expect(detail).toContainText('当前任务不在筛选结果中')
    await expect(detail).toContainText(job.id)
    await expect(detail).toContainText('已取消')
    await detail.getByText('定位当前任务').click()
    await expect(page.locator('.op-jobs[aria-pressed=true]')).toContainText(job.id)
    await page.reload()
    await expect(detail).toContainText(job.id)
  } finally {
    await request.post(path + '/end', { data: {} })
  }
})

test('不存在的任务、会话和事件链接不会悄悄展示其他记录', async ({ page }) => {
  await page.goto('/studio#executions/invalid')
  await expect(page.locator('.op-detail')).toContainText('任务不存在')
  await page.getByText('返回全部操作').click()
  await expect(page.locator('.op-detail h2')).toBeVisible()
  await page.goto('/studio#trace/invalid')
  await expect(page.getByText('未找到指定的会话或链路')).toBeVisible()
  await page.getByText('返回链路列表').click()
  await expect(page.locator('.op-event.op-selectable').first()).toBeVisible()
  await page.goto('/studio#trace?event=missing')
  await expect(page.locator('.op-detail')).toContainText('事件已过期')
  await page.getByText('查看可用事件').click()
  await expect(page.locator('.op-detail h2')).toBeVisible()
})

test('事件 ID 和链路 ID 可直接访问，同一页面切换 URL 不会保留过期选项', async ({ page, request }) => {
  const { events, job, path } = await scenario(request, '查订单 SC20260519')
  try {
    const start = events.find((e) => e.type === 'execution.created')!
    const end = events.find((e) => e.type === 'execution.completed')!
    await page.goto('/studio#trace/' + start.id)
    const detail = page.locator('.op-detail')
    await expect(detail).toContainText(start.id)
    await page.goto('/studio#trace/' + end.id)
    await expect(detail).toContainText(end.id)
    await page.goto('/studio#trace/' + end.traceId)
    await expect(detail).toContainText(end.traceId)
    await page.getByLabel('事件、参数或 ID').fill(start.id)
    await expect(detail).toContainText(start.id)
    await detail.getByText('查看任务').click()
    await expect(detail).toContainText(job.id)
    await page.goBack()
    await expect(detail).toContainText(start.id)
    await expect(page.getByLabel('事件、参数或 ID')).toHaveValue(start.id)
  } finally {
    await request.post(path + '/end', { data: {} })
  }
})

test('退出后同账号重新登录，浏览器后退不恢复之前的业务搜索内容', async ({ page }) => {
  const password = randomUUID()
  const slug = 'op-search-' + password.slice(0, 8)
  const prefix = '/t/' + slug
  const result = await page.request.post('/api/tenants', { data: { slug, name: '业务搜索验证', password } })
  expect(result.status()).toBe(201)
  const login = async () => {
    await page.getByLabel('账户名', { exact: true }).fill('admin')
    await page.getByLabel('密码', { exact: true }).fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.locator('.dm-monitor')).toBeVisible()
  }
  await page.goto(prefix + '/studio')
  await login()
  await page.getByRole('button', { name: '业务操作', exact: true }).click()
  const search = page.getByLabel('搜索客户、订单号或任务 ID')
  const privateTerm = '测试客户-' + randomUUID()
  await search.fill(privateTerm)
  const next = page.getByRole('button', { name: '模型接入', exact: true })
  await next.click()
  await page.goBack()
  await expect(search).toHaveValue(privateTerm)
  await next.click()
  await page.locator('button.profile').click()
  await page.getByRole('button', { name: '退出登录', exact: true }).click()
  await login()
  await page.goBack()
  await expect(search).toBeVisible()
  await expect(search).toHaveValue('', { timeout: 1500 })
})
