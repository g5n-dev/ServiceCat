import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test as base, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const id = 'SC20260518'
const other = 'SC20260519'
const address = '上海市金星路8号'
const changed = '北京市朝阳路19号'
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
async function fit(scope: Locator) {
  expect(await scope.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
}
const test = base.extend<{ warehouse: { url: string; calls: string[] } }>({
  warehouse: async ({}, use) => {
    const calls: string[] = []
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const part of req) body += part
      calls.push(body)
      const { orderId, address } = JSON.parse(body)
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ orderId, address, operation: 'order.address', status: '地址已更新' }))
    }).listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      await use({ calls, url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/address' })
    } finally {
      server.closeAllConnections()
      server.close()
    }
  },
})

async function setup(page: Page, url?: string) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio#'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const post = async (path: string, data: object) => {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path).toBeTruthy()
  }
  const initial = await state()
  const agent = initial.agents.find((a) => a.id === 'mia')!
  if (url) {
    const capabilityId = 'warehouse.address'
    await post('/capabilities', {
      id: capabilityId,
      name: '仓库改址',
      kind: 'http',
      risk: 'high',
      enabled: true,
      description: '',
      method: 'POST',
      url,
      timeoutMs: 3000,
      idempotent: true,
    })
    await post('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, capabilityId] })
    await post('/rules', { ...initial.rules.find((r) => r.type === 'order.address'), capabilityId })
  }
  const guest = await page.context().newPage()
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  const replies = guest.locator('.portal-turn.assistant')
  async function send(text: string) {
    const before = await replies.count()
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
    await expect(replies).toHaveCount(before + 1)
    await expect(guest.getByLabel('输入消息')).toHaveValue('')
    return replies.last()
  }
  const session = async () => (await state()).sessions[0]
  return { state, session, send, post, guest, studio, agent }
}

test('无回执不能用物流回复，客户、会话、质检与分支回放一致', async ({ page }, info) => {
  const { guest, state, send, studio, session } = await setup(page)
  await guest.setViewportSize({ width: 320, height: 740 })
  const reply = await send('退款 ' + other + ' 处理了吗？')
  await guest.screenshot({ animations: 'disabled', path: info.outputPath('guest.png') })
  await expect(reply).toContainText('没有找到订单 ' + other + ' 的退款记录')
  await expect(reply).not.toContainText(/已发货|物流|已退款/)
  await expect(reply.locator('.result-card')).toHaveCount(0)
  expect((await state()).tasks).toHaveLength(0)
  await fit(guest.locator('.portal-stream'))
  const s = await session()
  await page.goto(studio + 'sessions/' + s.id)
  const current = page.locator('.intent')
  await expect(current).toContainText('退款进度')
  await expect(current).toContainText('未找到记录')
  await expect(button(page, '查看引用的订单操作')).toHaveCount(0)
  await page.screenshot({ animations: 'disabled', path: info.outputPath('session.png') })
  await expect(page.locator('.tool-call')).toHaveCount(0)
  await page.goto(studio + 'trace/' + s.id)
  await button(page, '会话回放').click()
  const replay = page.locator('.op-replay')
  await replay.getByRole('button', { name: /退款进度/ }).click()
  await expect(replay.locator('section')).toContainText('没有找到订单 ' + other + ' 的退款记录')
  await page.keyboard.press('Escape')
  await page.goto(studio + 'quality/' + s.intents.at(-1)!.messageId + '?tab=metrics')
  await expect(page.locator('.tm-node')).toContainText('未找到记录')
  await button(page, '分支回放').click()
  const branch = page.getByRole('dialog', { name: '分支回放' })
  await button(branch, '沙盒回放').click()
  const replayed = branch.getByRole('article', { name: '原话重演' })
  await expect(replayed).toContainText('退款进度')
  await expect(replayed).toContainText('未找到记录')
  await expect(replayed).not.toContainText(/包裹|已发货|已退款|模拟步骤/)
  await expect(branch.locator('.fork-records')).toHaveCount(0)
  await fit(branch)
  await page.screenshot({ animations: 'disabled', path: info.outputPath('branch.png') })
  await page.keyboard.press('Escape')
  await page.goto(studio + 'sessions/' + s.id)
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await page.goto(studio + 'quality/' + s.intents.at(-1)!.messageId + '?tab=metrics')
  await page.setViewportSize({ width: 320, height: 740 })
  await expect(page.locator('.tm-node')).toContainText('No matching record')
  await expect(page.locator('.tm-node')).toContainText('Refund status')
  await page.locator('.tm-node').scrollIntoViewIfNeeded()
  await fit(page.locator('.tm-node'))
  await page.screenshot({ animations: 'disabled', path: info.outputPath('mobile.png') })
  await guest.getByLabel('输入消息').fill('请人工核对原订单')
  await button(guest, '转人工').click()
  await expect(button(guest, '已转人工')).toBeVisible()
  await expect(guest.getByLabel('输入消息')).toHaveValue('请人工核对原订单')
  expect((await state()).tasks).toHaveLength(0)
})

test('改址撤回后已打开的审批禁用，旧操作和错误地址不能执行', async ({ page, warehouse }, info) => {
  const { guest, state, send, studio } = await setup(page, warehouse.url)
  await expect(await send('修改收货地址为' + address + ' ' + id)).toContainText('需人工审批')
  const task = (await state()).tasks[0]
  await page.goto(studio + 'executions/' + task.id)
  await button(page, '批准执行').click()
  const approval = page.getByRole('dialog')
  const commit = button(approval, '确认批准执行')
  await expect(commit).toBeEnabled()
  await expect(approval).toContainText(address)
  await expect(await send('不要重复提交')).toContainText('仍在等待审批')
  await expect(commit).toBeEnabled()
  await expect(await send('不要修改收货地址 ' + id)).toContainText('已撤回')
  await guest.screenshot({ animations: 'disabled', path: info.outputPath('withdraw-guest.png') })
  await expect(commit).toBeDisabled()
  await expect(approval).toContainText('当前操作已失效')
  await page.setViewportSize({ width: 320, height: 740 })
  await page.screenshot({ animations: 'disabled', path: info.outputPath('withdraw-approval.png') })
  await fit(approval)
  await button(approval, '返回').click()
  const detail = page.locator('.op-detail')
  await expect(detail).toContainText('已取消')
  await expect(detail).not.toContainText('批准执行')
  expect((await state()).tasks).toMatchObject([{ id: task.id, status: 'cancelled', attempts: 0 }])
  await expect(await send(id + ' 的收货地址改到' + changed + '了吗？')).toContainText('不一致')
  await page.goto(studio + 'sessions/' + task.sessionId)
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(page.locator('.intent')).toContainText('地址不一致')
  await expect(button(page, '查看引用的订单操作')).toHaveCount(0)
  await expect(await send(id + ' 收货地址是否改到' + address + '？')).toContainText(/撤销|撤回|已取消/)
  await button(page, '查看引用的订单操作').click()
  await expect(page).toHaveURL(studio + 'executions/' + task.id)
  await expect(button(detail, '批准执行')).toHaveCount(0)
  expect((await state()).tasks).toHaveLength(1)
  expect(warehouse.calls).toEqual([])
})

test('内置申请可直接定位，撤销智能体授权后本轮问询不暴露原任务', async ({ page }) => {
  const { state, post, send, agent, studio } = await setup(page)
  await expect(await send('申请退款 ' + id)).toContainText('需人工审批')
  const task = (await state()).tasks[0]
  await expect(await send('退款 ' + id + ' 处理了吗？')).toContainText('需人工审批')
  await page.goto(studio + 'sessions/' + task.sessionId)
  await button(page, '查看引用的订单操作').click()
  await expect(page).toHaveURL(studio + 'executions/' + task.id)
  await post('/agents', { ...agent, capabilityIds: agent.capabilityIds.filter((c) => c !== 'order.refund') })
  const reply = await send('退款 ' + id + ' 处理了吗？')
  await expect(reply).toContainText('当前无法查询')
  await expect(reply).not.toContainText(/需人工审批|已退款|已发货/)
  const s = (await state()).sessions[0]
  const intent = s.intents.at(-1)!
  expect(intent).toMatchObject({ inquiryResult: 'unavailable', status: 'blocked' })
  expect(intent.inquiryIntentId).toBeUndefined()
  await page.goto(studio + 'quality/' + intent.messageId + '?tab=metrics')
  await expect(page.locator('.tm-node')).toContainText('无法查询')
  await expect(page.locator('.tm-node')).not.toContainText(task.id)
  await expect(button(page, '查看引用的订单操作')).toHaveCount(0)
  expect((await state()).tasks).toEqual([task])
})

test('流程直达回复时不能查询或伪报结果', async ({ page }) => {
  const { state, post, send, agent, studio, session } = await setup(page)
  const flowId = 'blocked-path'
  await post('/flows', {
    id: flowId,
    name: '不读取订单',
    enabled: true,
    nodes: [
      { id: 'start', type: 'trigger', value: '*', label: '进入', x: 0, y: 0 },
      { id: 'end', type: 'reply', value: '已经退款完成。', label: '回复', x: 200, y: 0 },
    ],
    edges: [{ id: 'e', source: 'start', target: 'end' }],
  })
  await post('/agents', { ...agent, flowId })
  const answer = await send('退款 ' + other + ' 处理了吗？')
  await expect(answer).toContainText('当前无法查询')
  await expect(answer).not.toContainText(/已经退款|物流|包裹/)
  expect((await state()).tasks).toHaveLength(0)
  await page.goto(studio + 'sessions/' + (await session()).id)
  await expect(page.locator('.intent')).toContainText('无法查询')
  await expect(button(page, '查看引用的订单操作')).toHaveCount(0)
})

test('同一轮查另一单物流，仍保留真实结果且只关联一次读取', async ({ page }) => {
  const { state, send, session, studio } = await setup(page)
  const reply = await send('退款 ' + id + ' 处理了吗？查物流 ' + other)
  await expect(reply).toContainText('没有找到订单 ' + id + ' 的退款记录')
  await expect(reply).toContainText(other)
  expect((await state()).tasks).toMatchObject([
    { capabilityId: 'logistics.query', input: { orderId: other }, status: 'completed' },
  ])
  await page.goto(studio + 'sessions/' + (await session()).id)
  await expect(page.locator('.tool-call')).toHaveCount(1)
  await expect(page.locator('.tool-call')).toContainText('物流查询')
  await expect(button(page, '查看引用的订单操作')).toHaveCount(0)
})

test('先问进度再补号，审批仅放行查询，未找到时不会展示物流', async ({ page }, info) => {
  const { post, state, send, studio, session, guest } = await setup(page)
  await post('/policy', { ...(await state()).policy, approval: 'all' })
  await expect(await send('退款处理了吗？')).toContainText('订单号')
  const initial = await session()
  expect(initial.intents.at(-1)).toMatchObject({ inquiryResult: 'missing_order' })
  await page.goto(studio + 'sessions/' + initial.id)
  await expect(page.locator('.intent')).toContainText('缺少订单号')
  const waiting = await send(other)
  await expect(waiting).toContainText('需人工审批')
  const task = (await state()).tasks[0]
  expect(task).toMatchObject({ status: 'waiting_approval', capabilityId: 'order.query', attempts: 0 })
  expect((await session()).intents.at(-1)?.inquiryResult).toBeUndefined()
  await expect(page.locator('.intent')).toContainText('仅查询本次会话中的操作记录')
  await expect(page.locator('.intent')).not.toContainText('未找到记录')
  await page.goto(studio + 'executions/' + task.id)
  await button(page, '批准执行').click()
  const approval = page.getByRole('dialog')
  await expect(approval).toContainText('仅查询本次会话中的操作记录')
  await expect(approval).toContainText(other)
  await page.screenshot({ animations: 'disabled', path: info.outputPath('gate.png') })
  await button(approval, '确认批准执行').click()
  await expect(guest.locator('.portal-turn.system').last()).toContainText(
    '没有找到订单 ' + other + ' 的退款记录',
  )
  await expect(guest.locator('.result-card')).toHaveCount(0)
  await expect(page.locator('.op-detail')).toContainText('本次会话没有匹配的记录')
  expect((await state()).tasks).toMatchObject([{ id: task.id, status: 'completed', attempts: 1 }])
})

test('队列中更正地址不会让打开的旧确认漂移，只有重新审批的新地址可送出', async ({
  page,
  warehouse,
}, info) => {
  const { state, send, guest, studio } = await setup(page, warehouse.url)
  const change = (value: string) => '修改收货地址为' + value + ' ' + id
  await expect(await send(change(address))).toContainText('需人工审批')
  const original = (await state()).tasks[0]
  await page.goto(studio + 'executions?tab=approval')
  await button(page, '批准执行').click()
  const form = page.getByRole('dialog')
  await expect(form).toContainText(address)
  const reply = await send('不对，改成' + change(changed))
  await expect(reply).toContainText('需人工审批')
  await expect(button(form, '确认批准执行')).toBeDisabled()
  await expect(form).toContainText(address)
  await expect(form).not.toContainText(changed)
  const [next, old] = (await state()).tasks
  expect(old).toMatchObject({ id: original.id, status: 'cancelled', attempts: 0 })
  expect(next).toMatchObject({ status: 'waiting_approval', input: { address: changed } })
  expect(warehouse.calls).toHaveLength(0)
  await button(form, '返回').click()
  await button(page, '查看下一项').click()
  const detail = page.locator('.op-detail')
  await expect(detail.locator('.ad-request')).toContainText(changed)
  await button(detail, '批准执行').click()
  await expect(form).toContainText(changed)
  await page.screenshot({ animations: 'disabled', path: info.outputPath('correction.png') })
  await button(form, '确认批准执行').click()
  await expect.poll(async () => (await state()).tasks.find((t) => t.id === next.id)?.status).toBe('completed')
  await expect(guest.locator('.portal-turn.system').last()).toContainText(id)
  const answer = await send(id + ' 的收货地址改到' + changed + '了吗？')
  await expect(answer).toContainText('已执行')
  expect(warehouse.calls.map((body) => JSON.parse(body))).toMatchObject([{ address: changed, orderId: id }])
  const checked = await state()
  expect(checked.tasks).toHaveLength(2)
  expect(checked.sessions[0].intents.at(-1)?.inquiryIntentId).toBe(next.intentId)
})

test('双单停办澄清期间批准其中一笔，访客点名查回执，再撤回另一笔，审批页同步失效', async ({ page }, info) => {
  const { guest, state, send, studio, session } = await setup(page)
  await guest.setViewportSize({ width: 320, height: 740 })
  for (const order of [id, other]) await expect(await send('申请退款 ' + order)).toContainText('需人工审批')
  const before = await state()
  const first = before.tasks.find((j) => j.input.orderId === id)!
  const second = before.tasks.find((j) => j.input.orderId === other)!
  await page.goto(studio + 'executions/' + first.id)
  const dialog = page.getByRole('dialog')
  const commit = button(dialog, '确认批准执行')
  await button(page, '批准执行').click()
  await expect(commit).toBeEnabled()
  await expect(await send('别再办了')).toContainText('完整订单号')
  const waiting = (await state()).tasks
  expect(
    waiting.map(({ withdrawalChoice, withdrawalChoiceVersion, ...job }) => {
      expect(withdrawalChoice).toBeTruthy()
      expect(withdrawalChoiceVersion).toBeTruthy()
      return job
    }),
  ).toEqual(before.tasks)
  await expect(commit).toBeDisabled()
  await expect(dialog).toContainText('本次确认已失效')
  await button(dialog, '返回').click()
  await button(page, '批准执行').click()
  await dialog.getByRole('checkbox').check()
  await expect(commit).toBeEnabled()
  await commit.click()
  await expect(guest.locator('.portal-turn.system').last()).toContainText(/SC20260518.*退款/)
  await page.goto(studio + 'executions/' + second.id)
  await button(page, '批准执行').click()
  await expect(commit).toBeDisabled()
  await dialog.getByRole('checkbox').check()
  await expect(commit).toBeEnabled()
  const receipt = await send(id + ' 的申请还算吗？')
  await expect(receipt).toContainText(/SC20260518.*退款/)
  await expect(receipt.locator('.result-card')).toHaveCount(0)
  expect((await session()).intents.at(-1)?.inquiryIntentId).toBe(first.intentId)
  // The answer closed the selection. The reviewed version must expire too.
  await expect(dialog).toContainText('本次确认已失效')
  await expect(commit).toBeDisabled()
  await button(dialog, '返回').click()
  await button(page, '批准执行').click()
  await expect(commit).toBeEnabled()
  await expect(await send(other + ' 别再办了')).toContainText('已撤回')
  await expect(commit).toBeDisabled()
  await expect(dialog).toContainText('当前操作已失效')
  await guest.reload()
  await expect(guest.locator('.portal-turn.assistant').last()).toContainText('已撤回')
  await fit(guest.locator('.portal-stream'))
  await guest.screenshot({ animations: 'disabled', path: info.outputPath('approval-race.png') })
  expect((await state()).tasks).toMatchObject([
    { id: second.id, status: 'cancelled', attempts: 0 },
    { id: first.id, status: 'completed', attempts: 1 },
  ])
})

test('重查多项结果时插问营业时间再补号，不能恢复更早的退款申请', async ({ page }) => {
  const { guest, send, state, session } = await setup(page)
  await send('申请退款')
  await send(id + ' 退款处理了吗？另外 ' + other + ' 退款处理了吗？')
  await expect(await send('再说一遍')).toContainText('多项结果')
  await expect(await send('营业时间')).toContainText('工作时间')
  await guest.reload()
  await expect(guest.locator('.portal-turn.assistant').last()).toContainText('工作时间')
  const answer = await send(other)
  await expect(answer).toContainText('没有找到订单 ' + other + ' 的退款记录')
  await expect(answer.locator('.result-card')).toHaveCount(0)
  expect((await session()).intents.at(-1)?.inquiryFor).toBe('order.refund')
  expect((await state()).tasks.every((j) => j.capabilityId === 'knowledge.query')).toBeTruthy()
})
