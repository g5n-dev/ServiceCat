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
  return { studio, guest, ask, state, api }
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

// Let the server commit and publish the new flow list, holding only
// the HTTP receipt until the inspector has rendered the SSE update.
async function slowFlowDelete(page: Page, id: string, beforeReceipt?: () => Promise<void>) {
  const path = '**/api/flows/' + id
  const inspector = page.locator('.st-inspector')
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    path,
    async (route) => {
      const response = await route.fetch()
      await gate
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  const receipt = page.waitForResponse(path)
  try {
    await remove(page, inspector)
    await expect(button(inspector, '删除')).toHaveCount(0)
    await expect(page.getByLabel('当前流程')).toHaveValue(id)
    await beforeReceipt?.()
  } finally {
    release()
    const response = await receipt
    expect(response.status()).toBe(200)
    await response.finished()
  }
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
  await slowFlowDelete(page, flow.id)
  await expect(page.getByLabel('当前流程')).not.toHaveValue(flow.id)
  const final = await state()
  expect(final.agents.map((a) => a.id)).toEqual(['mia'])
  expect(final.flows.some((f) => f.id === flow.id)).toBe(false)
  expect(final.sessions[0].status).toBe('ended')
})

test('在页面删除未绑定的临时流程，收到实际回执后切回保留流程，刷新后结果一致', async ({ page }) => {
  const { api, studio, state } = await workspace(page)
  const initial = (await state()).flows
  const id = 'spare-' + randomUUID().slice(0, 8)
  const flow = { ...initial[0], id, name: '备用流程', enabled: false }
  expect((await page.request.post(api + '/flows', { data: flow })).ok()).toBeTruthy()
  await studio('flow/' + id)
  await button(page, '流程设置').click()
  const current = page.getByLabel('当前流程')
  await expect(current).toHaveValue(id)
  const receipt = page.waitForResponse(
    (r) => r.url().endsWith('/api/flows/' + id) && r.request().method() === 'DELETE',
  )
  await remove(page, page.locator('.st-inspector'))
  expect((await receipt).ok()).toBeTruthy()
  await expect(current).toHaveValue(initial[0].id)
  await page.reload()
  await expect(current).toHaveValue(initial[0].id)
  await expect(current.locator('option').filter({ hasText: flow.name })).toHaveCount(0)
  expect((await state()).flows).toEqual(initial)
})

test('流程删除回执迟到时不会跳离新打开的智能体编辑器', async ({ page }) => {
  const { api, studio, state } = await workspace(page)
  const id = 'delete-' + randomUUID().slice(0, 8)
  const flow = { ...(await state()).flows[0], id, name: '待删除流程', enabled: false }
  expect((await page.request.post(api + '/flows', { data: flow })).ok()).toBeTruthy()
  await studio('flow/' + id)
  await button(page, '流程设置').click()
  const name = page.getByRole('dialog').getByLabel('名称')
  await slowFlowDelete(page, id, async () => {
    await button(page.locator('.st-inspector'), '智能体配置').click()
    await button(page, '新建智能体').click()
    await name.fill('未提交的改动')
  })
  await page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  )
  await expect(page).toHaveURL(/#agents$/)
  await expect(name).toHaveValue('未提交的改动')
  await expect(page.getByText('已删除「待删除流程」')).toHaveCount(0)
  expect((await state()).flows.some((f) => f.id === id)).toBe(false)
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
  // Hold an already confirmed request in transit. Once the new grant is
  // visible, the current UI correctly prevents starting another approval.
  const approval = '**/api/tasks/' + tasks[0].id + '/approve'
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    approval,
    async (route) => {
      await held
      await route.continue()
    },
    { times: 1 },
  )
  await button(page.locator('.op-detail'), '批准执行').click()
  const prompt = page.getByRole('dialog')
  await expect(prompt).toContainText('SC20260518')
  const started = page.waitForRequest(approval)
  await button(prompt, '确认批准执行').click()
  expect((await started).method()).toBe('POST')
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

  expect((await state()).tasks[0]).toMatchObject({ status: 'waiting_approval', attempts: 0 })
  const finished = page.waitForResponse(approval)
  release()
  expect((await finished).ok()).toBeTruthy()
  await expect(prompt).toBeHidden()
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

test('客户明确撤回原订单时，已打开的审批实时失效，另一笔退款保留到刷新后', async ({ page }) => {
  const { guest, state } = await pending(page, 'SC20260518')
  const original = await state()
  await button(page, '批准执行').click()
  const dialog = page.getByRole('dialog')
  const approve = button(dialog, '确认批准执行')
  await expect(approve).toBeEnabled()
  const send = async (text: string) => {
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
  }
  await send('申请退款 SC20260519')
  await expect(guest.locator('.portal-turn.assistant')).toHaveCount(2)
  await expect(approve).toBeEnabled()
  await send('不要取消订单 SC20260518')
  await expect(guest.locator('.portal-turn.assistant').last()).toContainText('已撤回')
  await expect(dialog).toContainText('当前操作已失效')
  await expect(approve).toBeDisabled()
  await button(dialog, '返回').click()
  await page.reload()
  await guest.reload()
  await expect(guest.locator('.portal-turn.assistant').last()).toContainText('已撤回')
  const after = await state()
  expect(after.tasks).toMatchObject([
    {
      capabilityId: 'order.refund',
      status: 'waiting_approval',
      attempts: 0,
      input: { orderId: 'SC20260519' },
    },
    { id: original.tasks[0].id, status: 'cancelled', attempts: 0 },
  ])
  expect(after.orders).toEqual(original.orders)
})

async function followUp(guest: Page, text: string) {
  const replies = guest.locator('.portal-turn.assistant')
  const before = await replies.count()
  await guest.getByLabel('输入消息').fill(text)
  await button(guest, '发送').click()
  await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
  await expect(replies).toHaveCount(before + 1)
  return replies.last()
}

test('客户报出分隔的订单号时不沿用上次查单，按同样报号撤回后旧审批即时失效', async ({ page }) => {
  const { studio, guest, state, ask } = await workspace(page)
  await studio('executions?tab=approval')
  await ask('查订单 SC20260518')
  await expect(guest.locator('.portal-turn.assistant')).toContainText('订单 SC20260518')
  const before = await state()
  expect(before.orders?.find((o) => o.id === 'SC20260518')?.status).toBe('未发货')
  const apply = '取消订单 SC 20260519'
  await expect(await followUp(guest, apply)).toContainText('需人工审批')
  const pending = await state()
  expect(pending.tasks).toMatchObject([
    {
      capabilityId: 'order.cancel',
      status: 'waiting_approval',
      attempts: 0,
      input: { orderId: 'SC20260519' },
    },
    {
      id: before.tasks[0].id,
      capabilityId: 'order.query',
      status: 'completed',
      input: { orderId: 'SC20260518' },
    },
  ])
  expect(pending.sessions[0].intents.at(-1)).toMatchObject({
    type: 'order.cancel',
    status: 'waiting_approval',
    entities: { orderId: 'SC20260519' },
  })
  expect(pending.sessions[0].messages.findLast((m) => m.role === 'user')?.text).toBe(apply)
  const waiting = page.locator('button.op-jobs').filter({ hasText: '待审批' })
  await waiting.click()
  await button(page.locator('.op-detail'), '批准执行').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('SC20260519')
  const approve = button(dialog, '确认批准执行')
  await expect(approve).toBeEnabled()
  await expect(await followUp(guest, '不要取消订单 SC 20260519')).toContainText('已撤回')
  await expect(dialog).toContainText('当前操作已失效')
  await expect(approve).toBeDisabled()
  await button(dialog, '返回').click()
  await page.reload()
  await guest.reload()
  await expect(guest.locator('.portal-turn.assistant').last()).toContainText('已撤回')
  await expect(waiting).toHaveCount(0)
  const after = await state()
  expect(after.tasks).toMatchObject([
    { id: pending.tasks[0].id, status: 'cancelled', attempts: 0, input: { orderId: 'SC20260519' } },
    { id: before.tasks[0].id, status: 'completed', attempts: 1 },
  ])
  expect(after.orders).toEqual(before.orders)
  expect(after.events.filter((e) => e.type === 'execution.cancelled').map((e) => e.taskId)).toEqual([
    pending.tasks[0].id,
  ])
})

test('客户改口明确改查另一订单，旧退款审批失效且新单只查询', async ({ page }) => {
  const { studio, guest, state, ask } = await workspace(page)
  await studio('executions?tab=approval')
  await ask('申请退款 SC20260519')
  await expect(guest.locator('.portal-turn.assistant')).toContainText('需人工审批')
  const before = await state()
  expect(before.tasks).toMatchObject([
    { capabilityId: 'order.refund', status: 'waiting_approval', input: { orderId: 'SC20260519' } },
  ])
  const waiting = page.locator('button.op-jobs').filter({ hasText: '待审批' })
  await waiting.click()
  await button(page.locator('.op-detail'), '批准执行').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('SC20260519')
  const answer = await followUp(guest, '不是这个，改查 SC20260518')
  const after = await state()
  expect(after.tasks).toMatchObject([
    { capabilityId: 'order.query', status: 'completed', attempts: 1, input: { orderId: 'SC20260518' } },
    { id: before.tasks[0].id, status: 'cancelled', attempts: 0 },
  ])
  await expect(answer).toContainText('订单 SC20260518')
  await expect(answer).not.toContainText('需人工审批')
  await expect(button(dialog, '确认批准执行')).toBeDisabled()
  await button(dialog, '返回').click()
  await page.reload()
  await guest.reload()
  await expect(answer).toContainText('订单 SC20260518')
  await expect(waiting).toHaveCount(0)
  expect((await state()).orders).toEqual(before.orders)
})

test('续办残缺单号时追问并复用原审批，管理员撤销后带附和词的续办不重复送审', async ({ page }) => {
  const order = 'SC20260518'
  const { guest, state } = await pending(page, order)
  const original = await state()
  const job = original.tasks[0]
  const origin = original.sessions[0].messages.find((m) => m.role === 'user')!
  const waiting = page.locator('button.op-jobs').filter({ hasText: '待审批' })
  await expect(await followUp(guest, '继续取消订单 SC')).toContainText('请指定要继续的订单号')
  const clarification = await state()
  expect(clarification.tasks).toEqual(original.tasks)
  expect(clarification.sessions[0].messages.findLast((m) => m.role === 'user')?.caseInfo).toMatchObject({
    continuationChoice: { type: 'order.cancel', incompleteOrder: true },
  })

  await expect(await followUp(guest, 'SC 20260518')).toContainText('需人工审批')
  await expect(waiting).toHaveCount(1)
  const resumed = await state()
  expect(resumed.tasks).toEqual(original.tasks)
  expect(resumed.sessions[0].messages.findLast((m) => m.role === 'user')?.caseInfo).toMatchObject({
    continuedFrom: origin.id,
    continuedIntentIds: [job.intentId],
  })

  await confirmAction(page, '取消任务', order)
  await expect(guest.locator('.portal-turn.system')).toContainText('已撤销')
  const answer = await followUp(guest, '嗯，继续取消订单 SC 20260518')
  await expect(answer).toContainText(/已撤销|无法继续/)
  await expect(answer).not.toContainText('需人工审批')
  await page.reload()
  await guest.reload()
  await expect(answer).toContainText(/已撤销|无法继续/)
  await expect(guest.locator('.portal-turn.system')).toHaveCount(1)
  await expect(waiting).toHaveCount(0)
  const final = await state()
  expect(final.tasks).toMatchObject([
    { id: job.id, capabilityId: 'order.cancel', status: 'cancelled', attempts: 0, input: { orderId: order } },
  ])
  expect(final.orders).toEqual(original.orders)
  expect(final.sessions[0].messages.find((m) => m.role === 'system')?.turnId).toBe(origin.id)
})

test('退款复述夹带另一单查单，访客即时看到两笔归属，审批后只收到原单一次退款', async ({ page }) => {
  const { studio, guest, ask, state } = await workspace(page)
  await studio('executions?tab=approval')
  await ask('退款 SC20260518')
  await expect(guest.locator('.portal-turn.assistant')).toContainText('需人工审批')
  const pending = (await state()).tasks[0]
  expect(pending).toMatchObject({ capabilityId: 'order.refund', status: 'waiting_approval', attempts: 0 })
  const input = guest.getByLabel('输入消息')
  await input.fill('查订单 SC20260519，退款 SC20260518')
  await button(guest, '发送').click()
  const reply = guest.locator('.portal-turn.assistant').last()
  await expect(reply).toContainText('SC20260519')
  await expect(reply).toContainText('已发货')
  await expect(reply).toContainText('SC20260518')
  await expect(reply).toContainText('审批')
  const wait = page.locator('button.op-jobs').filter({ hasText: '待审批' })
  await expect(wait).toHaveCount(1)
  await wait.click()
  await expect(page).toHaveURL(new RegExp('#executions/' + pending.id))
  await expect(page.locator('.op-detail')).toContainText('SC20260518')
  await confirmAction(page, '批准执行', 'SC20260518')
  await expect(page.locator('.op-detail')).toContainText('已完成')
  const receipt = guest.locator('.portal-turn.system').filter({ hasText: 'SC20260518 已退款' })
  await expect(receipt).toHaveCount(1)
  await guest.reload()
  await expect(receipt).toHaveCount(1)
  const final = await state()
  expect(final.tasks).toHaveLength(2)
  expect(final.tasks.find((t) => t.id === pending.id)).toMatchObject({ status: 'completed', attempts: 1 })
  expect(final.tasks.find((t) => t.id !== pending.id)).toMatchObject({
    capabilityId: 'order.query',
    input: { orderId: 'SC20260519' },
    status: 'completed',
  })
  expect(final.orders?.map((o) => o.status)).toEqual(['已退款', '已发货'])
  expect(
    final.events.filter((e) => e.taskId === pending.id && e.type === 'execution.dispatched'),
  ).toHaveLength(1)
})

test('删除智能体副本时若列表先于回执更新，仍能关闭原编辑器并继续配置', async ({ page }) => {
  const { studio, state } = await workspace(page)
  await studio('agents')
  const dialog = page.getByRole('dialog')
  const card = (name: string) =>
    page.locator('.st-agent').filter({ has: page.getByText(name, { exact: true }) })
  const original = card('小喵客服')
  await button(original, '复制智能体').click()
  await dialog.getByLabel('名称').fill('临时副本')
  await button(dialog, '保存智能体').click()
  await expect(dialog).toBeHidden()
  const copy = card('临时副本')
  await button(copy, '配置').click()
  // Hold the actual DELETE response until the SSE update removes the card.
  await page.route('**/api/agents/*', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue()
    const response = await route.fetch()
    await expect(copy).toHaveCount(0)
    await route.fulfill({ response })
  })
  const receipt = page.waitForResponse((r) => r.request().method() === 'DELETE')
  await remove(page, dialog)
  expect((await receipt).ok()).toBeTruthy()
  await expect(dialog).toBeHidden()
  await button(original, '配置').click()
  await expect(dialog.getByLabel('名称')).toHaveValue('小喵客服')
  expect((await state()).agents.map((a) => a.id)).toEqual(['mia'])
})

// The server has committed but the DELETE receipt is still in flight.
// Losing the list row must not turn an existing intent into a new one.
for (const replace of [false, true]) {
  test(
    '意图删除先收到列表更新，' + (replace ? '回执不能关闭后来打开的草稿' : '仍是原编辑器且回执可关闭它'),
    async ({ page }) => {
      const { api, studio, state } = await workspace(page)
      const id = 'remove-' + randomUUID().slice(0, 8)
      const rule = {
        id,
        name: id,
        type: 'stock.' + id,
        enabled: false,
        keywords: [id],
        risk: 'low',
        priority: 50,
        capabilityId: 'order.query',
      }
      const saved = await page.request.post(api + '/rules', { data: rule })
      expect(saved.ok()).toBeTruthy()
      await studio('intents')
      const row = page.locator('.st-rule').filter({ hasText: id })
      await row.click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toHaveAccessibleName('编辑意图')
      const path = '**/api/rules/' + id
      let unlock!: () => void
      const pending = new Promise<void>((resolve) => {
        unlock = resolve
      })
      await page.route(
        path,
        async (route) => {
          const response = await route.fetch()
          await pending
          await route.fulfill({ response })
        },
        { times: 1 },
      )
      const ack = page.waitForResponse(path)
      try {
        await remove(page, dialog)
        await expect(row).toHaveCount(0)
        await expect(dialog).toHaveAccessibleName('编辑意图')
        await expect(button(dialog, '保存意图')).toBeDisabled()
        await expect(button(dialog, '删除')).toBeDisabled()
        if (replace) {
          await button(dialog, '取消').click()
          await button(page, '新建意图').click()
          await dialog.getByLabel('意图名称').fill('未提交的查单草稿')
        }
      } finally {
        unlock()
        const response = await ack
        expect(response.status()).toBe(200)
        await response.finished()
      }
      if (replace) {
        await page.evaluate(
          () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
        )
        await expect(dialog.getByLabel('意图名称')).toHaveValue('未提交的查单草稿')
      } else await expect(dialog).toHaveCount(0)
      expect((await state()).rules.some((r) => r.id === id)).toBe(false)
    },
  )
}
