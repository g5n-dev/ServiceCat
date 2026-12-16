import { randomUUID } from 'node:crypto'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { State } from '../shared.ts'

const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })

// Fresh tenant for each scenario so approvals cannot change another test's demo order.
async function workspace(page: Page) {
  const slug = 'ops-' + randomUUID().slice(0, 8)
  const password = randomUUID()
  const prefix = '/t/' + slug
  const api = prefix + '/api'
  const created = await page.request.post('/api/tenants', { data: { slug, name: '任务验收', password } })
  expect(created.ok()).toBeTruthy()
  const login = await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })
  expect(login.ok()).toBeTruthy()
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const studio = (hash: string) => page.goto(prefix + '/studio#' + hash)
  const guest = await page.context().newPage()
  const ask = async (text: string) => {
    await guest.goto(prefix + '/chat')
    await button(guest, '以访客身份咨询').click()
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(guest.locator('.portal-turn.user')).toContainText(text)
  }
  return { studio, guest, ask, state }
}

async function saveFlow(page: Page) {
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/flows') && r.request().method() === 'POST')
  await button(page, '保存流程').click()
  const response = await saved
  expect(response.ok()).toBeTruthy()
  expect(await response.json()).toMatchObject({ ok: true, id: expect.any(String) })
}

async function remove(page: Page, scope: Locator) {
  page.once('dialog', (dialog) => dialog.accept())
  await button(scope, '删除').click()
}

async function confirmAction(page: Page, name: string, order: string) {
  await button(page.locator('.op-detail'), name).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText(order)
  await button(dialog, '确认' + name).click()
  await expect(dialog).toBeHidden()
}

test('画布创建和修改流程，智能体授权、复制和启停，客户实跑后解除删除限制', async ({ page }) => {
  const { studio, state, guest, ask } = await workspace(page)
  const dialog = page.getByRole('dialog')
  const inspector = page.locator('.st-inspector')
  const palette = page.locator('.st-palette')
  const card = (name: string) =>
    page.locator('.st-agent').filter({ has: page.getByText(name, { exact: true }) })
  const saveAgent = async () => {
    await button(dialog, '保存智能体').click()
    await expect(dialog).toBeHidden()
  }

  await studio('flow')
  await button(page, '新建流程').click()
  await page.getByLabel('流程名称').fill('查询后回复')
  await page.getByRole('switch', { name: '启用流程' }).click()
  await button(palette, '调用能力').click()
  await page.getByLabel('选择能力').selectOption('order.query')
  await button(palette, '回复用户').click()
  await page.getByLabel('回复模板').fill('初版 {{result}}')
  await saveFlow(page)
  const flow = (await state()).flows.find((f) => f.name === '查询后回复')!
  expect(flow.edges).toHaveLength(2)
  await studio('agents')
  await expect(button(page, '新建智能体')).toBeVisible()
  await studio('flow/' + flow.id)
  await expect(page.getByLabel('当前流程')).toHaveValue(flow.id)
  await page.locator('.react-flow__node').filter({ hasText: '回复用户' }).click()
  await expect(page.getByLabel('回复模板')).toHaveValue('初版 {{result}}')
  await page.getByLabel('回复模板').fill('已核对 {{result}}')
  await saveFlow(page)

  await studio('agents')
  await button(page, '新建智能体').click()
  await dialog.getByLabel('名称').fill('订单助手')
  await dialog.getByLabel('编排流程').selectOption(flow.id)
  await expect(dialog).toContainText('未获授权')
  await dialog.getByRole('button', { name: /能力授权/ }).click()
  await dialog.getByRole('checkbox', { name: /order\.query/ }).check()
  await expect(dialog).not.toContainText('未获授权')
  await saveAgent()
  await button(card('订单助手'), '复制智能体').click()
  await expect(dialog.getByLabel('名称')).toHaveValue('订单助手 副本')
  await saveAgent()
  await expect(button(card('订单助手 副本'), '仿真')).toBeDisabled()
  await button(card('订单助手 副本'), '配置').click()
  await remove(page, dialog)
  await expect(card('订单助手 副本')).toHaveCount(0)
  await button(card('订单助手'), '配置').click()
  await dialog.getByLabel('名称').fill('订单专员')
  await button(dialog, '角色与知识').click()
  await dialog.getByLabel('业务知识').fill('订单状态以查询结果为准。')
  await saveAgent()
  await expect(card('订单专员')).toContainText('查询后回复')
  await button(card('小喵客服'), '配置').click()
  await dialog.getByRole('switch', { name: '启用智能体' }).click()
  await saveAgent()
  await expect(card('小喵客服')).toContainText('已停用')
  await ask('查订单 SC20260519')
  await expect(guest.locator('.portal-turn.assistant')).toContainText(
    '已核对 订单 SC20260519 当前状态为「已发货」',
  )
  const live = await state()
  expect(live.agents.find((a) => a.id === live.sessions[0].agentId)).toMatchObject({
    name: '订单专员',
    flowId: flow.id,
    knowledge: '订单状态以查询结果为准。',
    capabilityIds: ['order.query'],
  })
  expect(live.tasks).toMatchObject([{ capabilityId: 'order.query', status: 'completed', attempts: 1 }])

  await studio('flow/' + flow.id)
  await button(page, '流程设置').click()
  await remove(page, inspector)
  await expect(inspector).toContainText('请先解除智能体与流程的绑定')
  await studio('agents')
  await button(card('订单专员'), '配置').click()
  await remove(page, dialog)
  await expect(dialog).toContainText('仍有会话在使用该智能体')
  await button(guest, '结束咨询').click()
  await expect(button(guest, '结束咨询')).toBeHidden()
  await remove(page, dialog)
  await expect(card('订单专员')).toHaveCount(0)
  await studio('flow/' + flow.id)
  await button(page, '流程设置').click()
  await remove(page, inspector)
  await expect(page.getByLabel('当前流程')).not.toHaveValue(flow.id)
  const final = await state()
  expect(final.agents.map((a) => a.id)).toEqual(['mia'])
  expect(final.flows.some((f) => f.id === flow.id)).toBe(false)
  expect(final.sessions[0].status).toBe('ended')
})

async function pending(page: Page, order: string) {
  const setup = await workspace(page)
  await setup.studio('executions?tab=approval')
  await setup.ask('取消订单 ' + order)
  await expect(setup.guest.locator('.portal-turn.assistant')).toContainText('需人工审批')
  await page.locator('button.op-jobs').filter({ hasText: '待审批' }).click()
  await expect(page.locator('.op-detail')).toContainText(order)
  expect((await setup.state()).tasks).toMatchObject([{ status: 'waiting_approval', attempts: 0 }])
  return setup
}

test('访客申请撤单，管理员退出确认后再批准，客户即时及刷新后只收到一次成功回执', async ({ page }) => {
  const { guest, state } = await pending(page, 'SC20260518')
  await button(page, '批准执行').click()
  await button(page.getByRole('dialog'), '返回').click()
  const before = await state()
  expect(before.tasks[0].status).toBe('waiting_approval')
  expect(before.orders?.find((o) => o.id === 'SC20260518')?.status).toBe('未发货')
  await confirmAction(page, '批准执行', 'SC20260518')
  await expect(page.locator('.op-detail')).toContainText('已完成')
  const result = guest.locator('.portal-turn.system')
  await expect(result).toContainText('订单 SC20260518 已取消。')
  await guest.reload()
  await expect(result).toContainText('订单 SC20260518 已取消。')
  const final = await state()
  expect(final.tasks).toMatchObject([{ id: before.tasks[0].id, status: 'completed', attempts: 1 }])
  expect(final.orders?.find((o) => o.id === 'SC20260518')?.status).toBe('已取消')
  expect(final.sessions[0].messages.at(-1)?.turnId).toBe(final.sessions[0].messages[0].id)
})

test('已发货订单撤单失败，管理员重试需再次审批，客户两次收到失败原因', async ({ page }) => {
  const { guest, state } = await pending(page, 'SC20260519')
  const initial = (await state()).tasks[0]
  const failure = '订单已发货或已关闭，无法取消。'
  await confirmAction(page, '批准执行', 'SC20260519')
  await expect(guest.locator('.portal-turn.system')).toContainText(failure)
  await expect(page.locator('.op-detail')).toContainText(failure)
  await confirmAction(page, '重试', 'SC20260519')
  await expect(button(page, '批准执行')).toBeVisible()
  expect((await state()).tasks).toMatchObject([{ id: initial.id, status: 'waiting_approval', attempts: 1 }])
  await confirmAction(page, '批准执行', 'SC20260519')
  await expect(guest.locator('.portal-turn.system')).toHaveCount(2)
  await expect(guest.locator('.portal-turn.system').last()).toContainText(failure)
  const final = await state()
  expect(final.tasks).toMatchObject([{ id: initial.id, status: 'failed', attempts: 2 }])
  expect(final.orders?.find((o) => o.id === 'SC20260519')?.status).toBe('已发货')
})

test('管理员取消待审批任务，访客应收到撤销结果', async ({ page }) => {
  const { guest, state } = await pending(page, 'SC20260518')
  await confirmAction(page, '取消任务', 'SC20260518')
  await expect(page.locator('.op-detail')).toContainText('已取消')
  const final = await state()
  expect(final.tasks).toMatchObject([{ status: 'cancelled', attempts: 0 }])
  expect(final.orders?.find((o) => o.id === 'SC20260518')?.status).toBe('未发货')
  await expect(guest.locator('.portal-turn.assistant')).toContainText('需人工审批')
  await expect(guest.locator('.portal-turn.system')).toContainText(/撤销|任务已取消/, { timeout: 2000 })
})

test('另一窗口撤回撤单权限，旧审批不能修改订单，客户刷新后仍只看到一次拒绝回执', async ({ page }) => {
  const { guest, state } = await pending(page, 'SC20260518')
  const { tasks, orders } = await state()
  const editor = await page.context().newPage()
  const url = new URL(page.url())
  url.hash = 'agents'
  await editor.goto(url.href)
  await button(editor.locator('.st-agent').filter({ hasText: '小喵客服' }), '配置').click()
  const dialog = editor.getByRole('dialog')
  await dialog.getByRole('button', { name: /能力授权/ }).click()
  const permission = dialog.getByRole('checkbox', { name: /order\.cancel/ })
  await expect(permission).toBeChecked()
  await permission.uncheck()
  await button(dialog, '保存智能体').click()
  await expect(dialog).toBeHidden()
  expect((await state()).agents.find((a) => a.id === 'mia')?.capabilityIds).not.toContain('order.cancel')

  await confirmAction(page, '批准执行', 'SC20260518')
  const reason = '能力配置或授权已变更，请重新发起请求。'
  await expect(page.locator('.op-detail')).toContainText(reason)
  const receipt = guest.locator('.portal-turn.system > div > p')
  await expect(receipt).toHaveText([reason])
  await guest.reload()
  await expect(receipt).toHaveText([reason])
  const after = await state()
  expect(after.tasks).toMatchObject([{ id: tasks[0].id, attempts: 0, status: 'failed' }])
  expect(after.orders).toEqual(orders)
  expect(after.events.some((e) => e.taskId === tasks[0].id && e.type === 'execution.dispatched')).toBe(false)
})

test('两步查询先审批后置任务，暂停后完成前置任务，继续后才向客户回传物流', async ({ page }) => {
  const { studio, state, guest, ask } = await workspace(page)
  const palette = page.locator('.st-palette')
  await studio('flow')
  await button(page, '新建流程').click()
  await page.getByLabel('流程名称').fill('双审查询')
  await page.getByRole('switch', { name: '启用流程' }).click()
  await button(palette, '人工审批').click()
  for (const cap of ['order.query', 'logistics.query']) {
    await button(palette, '调用能力').click()
    await page.getByLabel('选择能力').selectOption(cap)
  }
  await saveFlow(page)
  await studio('agents')
  await button(page, '配置').click()
  await page.getByLabel('编排流程').selectOption({ label: '双审查询' })
  await button(page, '保存智能体').click()
  await expect(page.locator('.st-agent')).toContainText('双审查询')
  await studio('executions')
  await ask('查询订单 SC20260519')
  await expect(guest.locator('.portal-turn.assistant')).toContainText('需人工审批')
  const detail = page.locator('.op-detail')
  const logistics = page.locator('button.op-jobs').filter({ hasText: '物流查询' })
  const order = page.locator('button.op-jobs').filter({ hasText: '订单查询' })
  // The first approval remains outstanding. This makes the second task's queue position deterministic.
  await logistics.click()
  await expect(detail).toContainText('前置任务')
  await confirmAction(page, '批准执行', 'SC20260519')
  await expect(logistics).toContainText('排队中')
  await button(detail, '暂停').click()
  await expect(logistics).toContainText('已暂停')
  await page.reload()
  await expect(logistics).toContainText('已暂停')
  await order.click()
  await confirmAction(page, '批准执行', 'SC20260519')
  await expect(order).toContainText('已完成')
  await expect(guest.locator('.portal-turn.system')).toContainText('已发货')
  await expect(logistics).toContainText('已暂停')
  expect((await state()).tasks.find((t) => t.capabilityId === 'logistics.query')).toMatchObject({
    attempts: 0,
    status: 'paused',
  })
  await logistics.click()
  await button(detail, '继续').click()
  await expect(logistics).toContainText('已完成')
  await expect(guest.locator('.portal-turn.system').last()).toContainText('杭州转运中心')
  const after = await state()
  expect(after.tasks).toHaveLength(2)
  for (const t of after.tasks) expect(t).toMatchObject({ attempts: 1, status: 'completed' })
  expect(after.events.filter((e) => e.type === 'task.control').map((e) => e.data.action)).toEqual([
    'approve',
    'pause',
    'approve',
    'resume',
  ])
})
