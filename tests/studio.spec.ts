import { test, expect } from '@playwright/test'
import type { State } from '../shared.ts'

test('binds an editable workflow, previews without side effects, persists and runs an agent', async ({
  page,
  request,
}) => {
  const name = '流程验收 ' + Date.now()
  const state = async () => (await (await request.get('/api/state')).json()) as State
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto('/studio#flow')
  await button('新建流程').click()
  await page.getByLabel('流程名称').fill(name)
  await page.getByRole('switch', { name: '启用流程' }).click()
  await button('关闭面板').click()
  const canvas = page.locator('.st-canvas')
  const bounds = (await canvas.boundingBox())!
  await page
    .locator('.st-palette')
    .getByText('回复用户')
    .dragTo(canvas, {
      targetPosition: { x: bounds.width * 0.84, y: bounds.height * 0.72 },
    })
  await page.getByLabel('节点名称').fill('验收回复')
  await page.getByLabel('回复模板').fill('已收到 {{orderId}} 的查询。')
  await button('关闭面板').click()
  const from = page.locator('.st-n-trigger .react-flow__handle.source')
  const to = page.locator('.st-n-reply .react-flow__handle.target')
  // Closing the inspector refits the canvas. A moving drop target can miss the pointer.
  await expect(to).toBeInViewport()
  await canvas.locator('.react-flow__viewport').evaluate(async (viewport) => {
    let last = ''
    let stable = 0
    const start = performance.now()
    while (stable < 4) {
      await new Promise(requestAnimationFrame)
      const transform = getComputedStyle(viewport).transform
      stable = transform === last ? stable + 1 : 0
      last = transform
      if (performance.now() - start > 5000) throw Error('流程画布未停止移动')
    }
  })
  await from.dragTo(to, { steps: 16 })
  await expect(page.locator('.react-flow__edge')).toHaveCount(1)
  await button('调试').click()
  const before = await state()
  await button('运行预览').click()
  await expect(page.locator('.st-result')).toContainText('验收回复')
  await expect(page.locator('.react-flow__node.st-visited')).toHaveCount(2)
  expect((await state()).tasks.length).toBe(before.tasks.length)
  const saved = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/flows'))
  await button('保存流程').click()
  expect((await saved).ok()).toBeTruthy()
  const flow = (await state()).flows.find((f) => f.name === name)!
  await expect(page).toHaveURL('/studio#flow/' + flow.id)
  await expect(page.locator('.st-flow > header .tag')).toHaveText('已启用')
  await expect(button('保存流程')).toBeDisabled()
  expect(flow.edges).toHaveLength(1)
  await page.goto('/studio#agents')
  await button('新建智能体').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('名称').fill(name)
  await dialog.getByLabel('编排流程').selectOption(flow.id)
  await button('保存智能体').click()
  await expect(page.locator('.st-agent').filter({ hasText: name })).toContainText(name)
  const agent = (await state()).agents.find((a) => a.name === name)!
  expect(agent.flowId).toBe(flow.id)
  await page.goto('/studio#sessions')
  await button('新建会话').click()
  await dialog.getByLabel('接待智能体').selectOption(agent.id)
  await dialog.getByLabel('访客名称').fill(name)
  await button('开始会话').click()
  await expect(page.locator('.conversation-head h2')).toHaveText(name)
  await page.locator('.composer textarea').fill('查订单 SC20260518')
  await button('发送').click()
  const answer = '已收到 SC20260518 的查询。'
  await expect(page.locator('.transcript')).toContainText(answer)
  await page.reload()
  await expect(page.locator('.transcript')).toContainText(answer)
  await button('会话操作').click()
  await button('结束会话').click()
  await button('确认结束').click()
  await expect(page.locator('.inactive')).toContainText('会话已结束')
  await page.goto('/studio#flow/' + flow.id)
  await expect(page.getByText('验收回复')).toBeVisible()
  await page.getByText('验收回复').click()
  await button('删除节点').click()
  await expect(page.locator('.react-flow__edge')).toHaveCount(0)
  await button('撤销').click()
  await expect(page.locator('.react-flow__edge')).toHaveCount(1)
  await request.delete('/api/agents/' + agent.id)
  await request.delete('/api/flows/' + flow.id)
})

test('通过 OpenAPI 配置能力和意图，未授权时预览，解除关联并删除后刷新核对', async ({ page }) => {
  const marker = 'stock' + Date.now()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto('/studio#capabilities')
  await button('导入 OpenAPI').click()
  await page.getByLabel('OpenAPI JSON').fill(
    JSON.stringify({
      openapi: '3.1.0',
      servers: [{ url: 'https://example.invalid/' }],
      paths: { '/stock': { get: { summary: marker } } },
    }),
  )
  await button('解析接口').click()
  await page.getByText(marker, { exact: true }).click()
  await expect(page.getByLabel('请求地址')).toHaveValue('https://example.invalid/stock')
  await page.getByLabel('能力标识').fill(marker)
  await button('保存能力').click()
  await expect(page.locator('button.st-cap').filter({ hasText: marker })).toBeVisible()
  await page.goto('/studio#intents')
  await button('新建意图').click()
  await page.getByLabel('意图名称').fill(marker)
  await page.getByLabel('意图标识').fill(marker + '.lookup')
  await page.getByRole('dialog').getByRole('textbox').last().fill(marker)
  await page.getByLabel('映射能力').selectOption(marker)
  await button('保存意图').click()
  await expect(page.locator('.st-rule').filter({ hasText: marker })).toBeVisible()
  await page.getByLabel('用户输入').fill(marker)
  await button('运行预览').click()
  await expect(page.locator('.st-result')).toContainText(marker + '.lookup')
  await expect(page.locator('.st-result')).toContainText('未授权')
  for (const [tab, selector, resource] of [
    ['intents', '.st-rule', 'rules'],
    ['capabilities', 'button.st-cap', 'capabilities'],
  ]) {
    await page.goto('/studio#' + tab)
    const row = page.locator(selector).filter({ hasText: marker })
    await row.click()
    const dialog = page.getByRole('dialog')
    page.once('dialog', (confirmation) => void confirmation.accept())
    const removed = page.waitForResponse(
      (r) => r.request().method() === 'DELETE' && r.url().includes('/api/' + resource + '/'),
    )
    await dialog.getByRole('button', { name: '删除', exact: true }).click()
    expect((await removed).ok()).toBeTruthy()
    await expect(dialog).toHaveCount(0)
    await expect(row).toHaveCount(0)
    await page.reload()
    await expect(page.locator(selector).first()).toBeVisible()
    await expect(row).toHaveCount(0)
  }
})

test('creates a version after evaluation and restores the prior policy through the UI', async ({
  page,
  request,
}) => {
  const marker = '策略回归 ' + Date.now()
  const state = async () => (await (await request.get('/api/state')).json()) as State
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const original = (await state()).policy
  await page.goto('/studio#deployment')
  await page.getByLabel('版本说明').fill(marker)
  await button('保存快照').click()
  await expect(page.locator('.st-ver').filter({ hasText: marker })).toBeVisible()
  await page.goto('/studio#policies')
  await page.getByRole('switch', { name: '允许预测' }).click()
  await button('发布策略').click()
  await expect.poll(async () => (await state()).policy.allowPredict).toBe(!original.allowPredict)
  await button('版本与回滚').click()
  await page.locator('.st-ver').filter({ hasText: marker }).click()
  await expect(page.locator('.st-aside')).toContainText('将更新')
  page.once('dialog', (dialog) => dialog.accept())
  await button('回滚到此版本').click()
  await expect.poll(async () => (await state()).policy).toEqual(original)
  await expect(page.locator('.st-ver').first()).toContainText('回滚前自动备份')
})
