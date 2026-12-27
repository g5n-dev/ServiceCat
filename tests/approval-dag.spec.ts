import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { State } from '../shared.ts'
import { newWorkspace } from './commitFixture'

const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
const order = 'SC20260518'
const receiptId = 'rc-20261216-001'

async function pending(page: Page, endpoint: string) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function post(path: string, data: unknown) {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path).toBeTruthy()
  }
  const before = await state()
  const capabilityId = 'warehouse.cancel'
  await post('/capabilities', {
    id: capabilityId,
    name: '仓库撤单',
    kind: 'http',
    description: '',
    risk: 'high',
    enabled: true,
    method: 'POST',
    url: endpoint,
    timeoutMs: 1000,
  })
  const agent = before.agents.find((a) => a.id === 'mia')!
  await post('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, capabilityId] })
  await post('/rules', { ...before.rules.find((r) => r.type === 'order.cancel'), capabilityId })

  const guest = await page.context().newPage()
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  async function send(text: string) {
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
  }
  await send('取消订单 ' + order)
  await expect(guest.locator('.portal-turn.assistant')).toContainText('需人工审批')
  const start = await state()
  expect(start.tasks).toMatchObject([{ capabilityId, status: 'waiting_approval', attempts: 0 }])
  const task = start.tasks[0]
  expect(task.sandbox).toBeFalsy()
  const path = api + '/tasks/' + task.id + '/'
  const writes: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (request.method() === 'POST' && url.pathname.startsWith(api + '/tasks/')) writes.push(url.pathname)
  })
  async function submit(control: Locator, action: string) {
    const response = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith(path + action),
    )
    await control.click()
    expect((await response).ok(), action).toBeTruthy()
    await expect(page.getByRole('dialog')).toBeHidden()
  }
  await page.goto(prefix + '/studio#executions/' + task.id)
  return { state, task, start, writes, path, submit, send, guest }
}

for (const action of ['accept', 'reject'] as const) {
  const accept = action === 'accept'
  const title = accept ? '确认端侧结果' : '标记异常'
  const note = accept ? '仓库记录与端侧回执一致' : '仓库记录不符，转人工核实'
  test('审批分支预览不提交，登记回执后' + title + '不重放撤单，刷新保留审核记录', async ({ page }) => {
    const calls: string[] = []
    const peer = createServer((req, res) => {
      calls.push(req.method + ' ' + req.url)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
    }).listen(0, '127.0.0.1')
    try {
      await once(peer, 'listening')
      const endpoint = 'http://127.0.0.1:' + (peer.address() as AddressInfo).port + '/cancel'
      const { state, task, start, writes, path, submit, send, guest } = await pending(page, endpoint)
      const detail = page.locator('.op-detail')
      const dialog = (name: string) => page.getByRole('dialog', { name })
      await expect(button(detail, '批准执行')).toBeVisible()
      await expect(button(detail, '取消任务')).toBeVisible()
      await button(detail, '查看分支图').click()
      const graph = dialog('审批分支图')
      await button(graph, accept ? '预览取消路径' : '预览批准路径').click()
      await expect(button(graph, accept ? '核对并取消' : '核对并批准')).toBeEnabled()
      await button(graph, accept ? '预览批准路径' : '预览取消路径').click()
      await button(graph, accept ? '核对并批准' : '核对并取消').click()
      await expect(graph).toBeHidden()
      const confirm = dialog(accept ? '批准执行' : '取消任务')
      await expect(confirm).toContainText(order)
      await expect(confirm).toContainText(endpoint)
      await expect(button(confirm, accept ? '确认批准执行' : '确认取消任务')).toBeEnabled()
      await button(confirm, '返回').click()
      expect((await state()).tasks).toEqual(start.tasks)
      expect(writes).toEqual([])
      expect(calls).toEqual([])

      const oldTab = await page.context().newPage()
      await oldTab.goto(page.url())
      await button(oldTab, '批准执行').click()
      await expect(button(oldTab, '确认批准执行')).toBeEnabled()
      await button(detail, '登记端侧回执').click()
      const registration = dialog('登记端侧回执')
      await registration.getByLabel('回执编号').fill(receiptId)
      await submit(button(registration, '登记并拦截'), 'receipt')
      await expect(detail).toContainText(receiptId)
      await expect(button(oldTab, '确认批准执行')).toBeDisabled()
      await oldTab.close()
      await page.getByRole('button', { name: /端侧待审/ }).click()
      await expect(detail).toContainText(receiptId)
      await expect(button(detail, '批准执行')).toHaveCount(0)
      await expect(button(detail, '取消任务')).toHaveCount(0)
      await expect(button(detail, '确认端侧结果')).toBeVisible()
      await expect(button(detail, '标记异常')).toBeVisible()
      const registered = await state()
      expect(registered.tasks).toMatchObject([
        {
          id: task.id,
          status: 'waiting_approval',
          attempts: 0,
          receipt: { receiptId, source: 'admin', executedAt: expect.any(Number) },
        },
      ])
      expect(registered.sessions[0].messages).toEqual(start.sessions[0].messages)
      if (!accept) {
        await button(detail, title).click()
        await dialog(title).getByLabel('审核意见').fill('旧意见')
        await send('不要取消了')
        await expect(dialog(title)).toContainText('客户已请求撤回')
        await expect(button(dialog(title), '确认异常并停止')).toBeDisabled()
        await page.keyboard.press('Escape')
        await expect(detail).toContainText('客户已请求撤回')
        await expect(guest.locator('.portal-turn.assistant').last()).toContainText('无法确认是否撤回')
      }
      const messages = (await state()).sessions[0].messages
      await button(detail, title).click()
      const review = dialog(title)
      const save = button(review, accept ? '确认审核通过' : '确认异常并停止')
      await expect(save).toBeDisabled()
      await review.getByLabel('审核意见').fill(note)
      expect(writes).toEqual([path + 'receipt'])
      await submit(save, action)
      await page.reload()
      await expect(detail).toContainText(receiptId)
      await expect(detail).toContainText(note)
      await expect(
        detail.getByRole('button', { name: /^(批准执行|取消任务|确认端侧结果|标记异常|重试)$/ }),
      ).toHaveCount(0)
      await guest.reload()
      await expect(guest.locator('.portal-turn.assistant').last()).toContainText(
        accept ? '需人工审批' : '无法确认是否撤回',
      )
      await expect(guest.locator('.portal-turn.system')).toHaveCount(0)
      const final = await state()
      expect(final.tasks).toMatchObject([
        {
          id: task.id,
          attempts: 0,
          status: accept ? 'completed' : 'failed',
          receipt: {
            receiptId,
            review: accept ? 'accepted' : 'rejected',
            note,
            reviewer: 'admin',
            reviewedAt: expect.any(Number),
          },
        },
      ])
      expect(final.sessions[0].messages).toEqual(messages)
      expect(final.orders).toEqual(start.orders)
      expect(
        final.events.filter((e) => e.taskId === task.id && e.type === 'execution.dispatched'),
      ).toHaveLength(0)
      expect(writes).toEqual([path + 'receipt', path + action])
      expect(calls).toEqual([])
    } finally {
      peer.closeAllConnections()
      peer.close()
      await once(peer, 'close')
    }
  })
}

test('多步审批图核对后继，缩放与节点选择不会调用任务，跳转后可返回', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const base = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(base + '/state')).json()
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(base + path, { data })
    expect(res.ok()).toBeTruthy()
    return res.json()
  }
  const before = await state()
  const flow = before.flows[0]
  flow.nodes.find((n) => n.id === 'if')!.value = 'orderId=SC20260518'
  flow.nodes.push({ id: 'next', type: 'capability', value: 'logistics.query', label: '物流', x: 10, y: 10 })
  flow.edges.at(-1)!.target = 'next'
  flow.edges.push({ id: 'done', source: 'next', target: 'reply' })
  await post('/flows', flow)
  await post('/agents', { ...before.agents[0], flowId: flow.id })
  const { id } = await post('/sessions', { agentId: 'mia', channel: 'chat' })
  await post('/sessions/' + id + '/messages', { text: '昨天的订单' })
  const [next, first] = (await state()).tasks
  await page.goto(prefix + '/studio#executions/' + first.id)
  await button(page, '查看分支图').click()
  const dialog = page.getByRole('dialog', { name: '审批分支图' })
  await expect(dialog.locator('.ad-node')).toHaveCount(6)
  await expect(dialog).toContainText('停止时连带拦截 1')
  await button(dialog, '预览取消路径').click()
  await expect(dialog.locator('.ad-affected')).toContainText('物流查询')
  await button(dialog, '放大').click()
  await button(dialog, '适应画布').click()
  await dialog.locator('.ad-node').filter({ hasText: '物流查询' }).click()
  await button(dialog, '查看任务').click()
  await expect(page).toHaveURL(new RegExp('executions/' + next.id))
  await page.goBack()
  await expect(page).toHaveURL(new RegExp('executions/' + first.id))
  await page.setViewportSize({ width: 320, height: 620 })
  await button(page, '查看分支图').click()
  await expect(dialog).toBeVisible()
  expect(await dialog.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  expect((await state()).tasks.every((t) => t.attempts === 0 && t.status === 'waiting_approval')).toBe(true)
})

test('订单改址的批准与执行结果进入裁决时间线并显示前后地址', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const post = async (path: string, data: unknown) => {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  const before = await (await page.request.get(api + '/state')).json() as State
  const oldAddress = before.orders!.find((item) => item.id === order)!.address
  const nextAddress = '上海市徐汇区天平路100号'
  const session = await post('/sessions', { agentId: 'mia', channel: 'chat' })
  await post('/sessions/' + session.id + '/messages', {
    text: '修改地址 ' + order + ' 地址改为' + nextAddress,
  })
  const pendingState = await (await page.request.get(api + '/state')).json() as State
  const task = pendingState.tasks.find((item) => item.capabilityId === 'order.address')!
  expect(task.status).toBe('waiting_approval')
  await page.goto(prefix + '/studio#executions/' + task.id)
  const detail = page.locator('.op-detail')
  await button(detail, '批准执行').click()
  const confirm = page.getByRole('dialog', { name: '批准执行' })
  await button(confirm, '确认批准执行').click()
  await expect(confirm).toBeHidden()
  const ledger = detail.locator('.decision-ledger')
  await expect(ledger.locator('[data-decision-action="approve"]')).toHaveCount(1)
  await expect(ledger.locator('[data-decision-action="complete"]')).toHaveCount(1)
  await expect(ledger).toContainText(oldAddress)
  await expect(ledger).toContainText(nextAddress)
  await expect(ledger).toContainText('结果哈希')
  await expect(ledger).toContainText('前序裁决')
  const response = await page.request.get(api + '/tasks/' + task.id + '/decisions')
  expect(response.ok()).toBeTruthy()
  const audit = await response.json()
  expect(audit.decisions.map((item: { action: string }) => item.action)).toEqual(['approve', 'complete'])
  expect(JSON.parse(audit.decisions[0].beforeSnapshot).address).toBe(oldAddress)
  expect(JSON.parse(audit.decisions[1].afterSnapshot).address).toBe(nextAddress)
})
