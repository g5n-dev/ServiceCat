import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { Flow, State } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const preview = (page: Page) => button(page, '运行预览')
const input = (page: Page) => page.getByLabel('用户输入')
const detail = (page: Page) => page.locator('.st-trace-detail')
const visited = (page: Page) => page.locator('.st-canvas .st-visited')

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { resolve, promise }
}

test('同一条件的两个出口汇入同一节点时，按意图切换实际连线、审批、延迟和授权结果', async ({
  page,
  request,
}) => {
  const id = 'trace-' + randomUUID()
  const flow: Flow = {
    id,
    name: id,
    enabled: true,
    nodes: [
      { id: 'start', type: 'trigger', x: 0, y: 100, label: '收到请求', value: '*' },
      { id: 'branch', type: 'condition', x: 260, y: 100, label: '取消请求', value: 'intent=order.cancel' },
      { id: 'delay', type: 'wait', x: 520, y: 100, label: '稍候', value: '350' },
      { id: 'tool', type: 'capability', x: 780, y: 100, label: '调用匹配能力', value: '' },
    ],
    edges: [
      { id: 'start-branch', source: 'start', target: 'branch' },
      { id: 'yes-delay', source: 'branch', target: 'delay', branch: 'yes' },
      { id: 'no-delay', source: 'branch', target: 'delay', branch: 'no' },
      { id: 'delay-tool', source: 'delay', target: 'tool' },
    ],
  }
  const state = async (): Promise<State> => (await request.get('/api/state')).json()
  const before = await state()
  const agent = {
    ...before.agents.find((a) => a.id === 'mia')!,
    id,
    name: id,
    capabilityIds: ['order.query'],
    flowId: id,
  }
  expect((await request.post('/api/flows', { data: flow })).ok()).toBeTruthy()
  try {
    expect((await request.post('/api/agents', { data: agent })).ok()).toBeTruthy()
    await page.goto('/studio#flow/' + id)
    await button(page, '调试').click()
    await page.getByLabel('模拟智能体').selectOption('mia')
    await input(page).fill('查订单 SC20260519，取消订单 SC20260519')
    await preview(page).click()
    const cancel = page.getByRole('radio', { name: /order\.cancel/ })
    const query = page.getByRole('radio', { name: /order\.query/ })
    const yes = page.getByTestId('rf__edge-yes-delay')
    const no = page.getByTestId('rf__edge-no-delay')
    await cancel.check()
    await expect(yes).toHaveClass(/st-visited/)
    await expect(no).toHaveClass(/st-omitted/)
    await expect(page.locator('.react-flow__edge.st-visited')).toHaveCount(3)
    await expect(detail(page).getByText('是', { exact: true })).toBeVisible()
    await expect(detail(page)).toContainText('order.cancel · 350 ms')
    await expect(detail(page).getByText('需审批', { exact: true })).toBeVisible()
    await cancel.press('ArrowDown')
    await expect(query).toBeChecked()
    await expect(no).toHaveClass(/st-visited/)
    await expect(yes).toHaveClass(/st-omitted/)
    await expect(detail(page).getByText('否', { exact: true })).toBeVisible()
    await expect(detail(page)).toContainText('order.query · 350 ms')
    await expect(detail(page).getByText('免审批', { exact: true })).toBeVisible()
    await expect(detail(page)).not.toContainText('需审批')
    await page.getByLabel('模拟智能体').selectOption(id)
    await expect(visited(page)).toHaveCount(0)
    await expect(detail(page)).toHaveCount(0)
    await preview(page).click()
    await cancel.check()
    await expect(detail(page).getByText('已拦截')).toBeVisible()
    await expect(detail(page).locator('.st-error')).toContainText('未授权')
    await expect(detail(page)).not.toContainText('计划调用')
    await expect(yes).toHaveClass(/st-visited/)
    await query.check()
    await expect(detail(page)).not.toContainText('未授权')
    expect((await state()).tasks.length).toBe(before.tasks.length)
  } finally {
    await request.delete('/api/agents/' + id)
    await request.delete('/api/flows/' + id)
  }
})

test('条件实时校验与服务端一致，窄屏按订单切换同名意图并保留未保存的草稿', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/studio#flow/order-service')
  const condition = page.locator('.react-flow__node[data-id="if"]')
  await condition.click()
  const expression = page.getByLabel('匹配条件')
  await expression.fill('risk=critical')
  const issue = '风险等级应为 low、medium 或 high'
  await expect(expression).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByRole('alert')).toHaveText(issue)
  await button(page, '调试').click()
  await preview(page).click()
  await expect(page.locator('.st-preview').getByRole('alert')).toHaveText(issue)
  await expect(visited(page)).toHaveCount(0)
  await condition.click()
  await expression.fill('orderId=SC123')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await button(page, '调试').click()
  await input(page).fill('查订单 SC123，查订单 SC456')
  await preview(page).click()
  const first = page.getByRole('radio', { name: /SC123/ })
  const second = page.getByRole('radio', { name: /SC456/ })
  await expect(first).toBeInViewport()
  await expect(button(page, '关闭面板')).toBeInViewport()
  await first.check()
  await expect(page.locator('.react-flow__node[data-id="check"]')).toHaveClass(/st-visited/)
  await expect(detail(page)).toContainText('需审批')
  await second.check()
  await expect(page.locator('.react-flow__node[data-id="check"]')).toHaveClass(/st-omitted/)
  await expect(detail(page)).toContainText('SC456')
  await expect(detail(page)).not.toContainText('需审批')
  const graph = await page.locator('.st-canvas').boundingBox()
  const panel = await page.locator('.st-inspector').boundingBox()
  expect(graph!.y + graph!.height).toBeLessThanOrEqual(panel!.y + 1)
  expect(await page.locator('.st-preview').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBeTruthy()
  await condition.click()
  await expect(expression).toHaveValue('orderId=SC123')
  await expect(visited(page)).toHaveCount(0)
})

test('编辑输入立即解除正在等待的预览，迟到的旧请求不能还原旧路径', async ({ page }) => {
  await page.goto('/studio#flow/order-service')
  await button(page, '调试').click()
  await input(page).fill('取消订单 SC123')
  const received = deferred<number>()
  const resume = deferred()
  const released = deferred()
  await page.route(
    '**/api/preview',
    async (route) => {
      const response = await route.fetch()
      received.resolve(response.status())
      await resume.promise
      try {
        await route.fulfill({ response })
      } finally {
        released.resolve()
      }
    },
    { times: 1 },
  )
  await preview(page).click()
  try {
    expect(await received.promise).toBe(200)
    await input(page).fill('查订单 SC456')
    await preview(page).click()
    await expect(detail(page)).toContainText('SC456')
  } finally {
    resume.resolve()
  }
  await released.promise
  await expect(page.getByTestId('rf__edge-e3')).toHaveClass(/st-visited/)
  await expect(detail(page)).not.toContainText('SC123')
  await input(page).fill('取消订单 SC123')
  await expect(visited(page)).toHaveCount(0)
  await expect(detail(page)).toHaveCount(0)
})

test('意图试跑中止后移除分段结果，重新预览仅展示完整请求', async ({ page }) => {
  await page.goto('/studio#intents')
  await input(page).fill('查订单 SC123，然后取消订单 SC123')
  await button(page, '分段模拟').click()
  await expect(page.locator('.st-revisions')).toBeVisible()
  await button(page, '停止').click()
  await expect(page.locator('.st-result')).toHaveCount(0)
  await preview(page).click()
  await expect(page.locator('.st-path-picker input')).toHaveCount(2)
  await expect(page.locator('.st-revisions')).toHaveCount(0)
})

test('风险条件保留分支判断时的低风险，选中不符的退款能力后显示最终高风险并阻止误派', async ({
  page,
  request,
}) => {
  const tasks = async () => ((await (await request.get('/api/state')).json()) as State).tasks
  const before = await tasks()
  await page.goto('/studio#flow/order-service')
  await page.locator('.react-flow__node[data-id="if"]').click()
  await page.getByLabel('匹配条件').fill('risk=high')
  await page.locator('.react-flow__node[data-id="call"]').click()
  await page.getByLabel('选择能力').selectOption('order.refund')
  await button(page, '调试').click()
  await input(page).fill('查订单 SC20260519')
  await preview(page).click()
  const result = detail(page)
  const final = result.locator('.st-actions')
  const comparison = result.locator('.st-line').filter({ has: page.locator('.st-risk') })
  await expect(result.getByText('order.query', { exact: true })).toBeVisible()
  await expect(result.locator('.st-line').filter({ hasText: 'risk=high' })).toContainText('否')
  await expect(page.getByTestId('rf__edge-e3')).toHaveClass(/st-visited/)
  await expect(page.getByTestId('rf__edge-e2')).toHaveClass(/st-omitted/)
  await expect(comparison).toContainText('判断时风险')
  await expect(comparison.locator('.st-risk')).toHaveText('低风险')
  await expect(final).toContainText('最终风险')
  await expect(final.locator('.st-risk')).toHaveText('高风险')
  await expect(result.locator('.st-error')).toContainText('订单操作与识别意图不一致')
  await expect(result.getByText('计划调用')).toHaveCount(0)
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await expect(page.getByRole('dialog')).toHaveAccessibleName('Appearance & language')
  await button(page, 'Done').click()
  await page.setViewportSize({ width: 320, height: 720 })
  await expect(comparison).toContainText('Risk at this branch')
  await expect(comparison.locator('.st-risk')).toHaveText('Low risk')
  await expect(final).toContainText('Final risk')
  await expect(final.locator('.st-risk')).toHaveText('High risk')
  await expect(result.locator('.st-error')).toContainText('does not match the detected intent')
  await page.getByLabel('User input').fill('退款 SC20260519')
  await button(page, 'Run preview').click()
  await expect(result.locator('.st-line').filter({ hasText: 'Approval required' })).toContainText(
    'order.refund',
  )
  expect(await page.locator('.st-preview').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBeTruthy()
  expect(await tasks()).toEqual(before)
})
