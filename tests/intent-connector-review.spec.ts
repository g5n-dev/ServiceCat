import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test as base, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const orderId = 'SC20260518'
const other = 'SC20260519'
const operation = 'order.refund'
const mismatch = '外部回执的订单号不匹配。'
const basis = '业务流水 ID T-2049，财务确认'
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
const dialog = (scope: Page) => scope.getByRole('dialog', { name: '核实订单结果' })
const fit = async (scope: Locator) =>
  expect(await scope.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)

const test = base.extend<{
  peer: { url: string; calls: { orderId: string; key: string }[]; result: object }
}>({
  peer: async ({}, use) => {
    const peer = {
      url: '',
      calls: [] as { orderId: string; key: string }[],
      result: { orderId: other, operation, message: '已退款' },
    }
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const part of req) body += part
      peer.calls.push({ orderId: JSON.parse(body).orderId, key: String(req.headers['idempotency-key']) })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(peer.result))
    }).listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      peer.url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/refund'
      await use(peer)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  },
})

async function setup(page: Page, url: string, split = false) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const post = async (path: string, data: object) => {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path).toBeTruthy()
  }
  const before = await state()
  const capabilityId = 'warehouse.refund'
  await post('/capabilities', {
    id: capabilityId,
    name: '仓库退款',
    kind: 'http',
    risk: 'high',
    description: '',
    enabled: true,
    method: 'POST',
    url,
    timeoutMs: 3000,
    idempotent: true,
  })
  const agent = before.agents.find((a) => a.id === 'mia')!
  await post('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, capabilityId] })
  await post('/rules', { ...before.rules.find((r) => r.type === operation), capabilityId })
  const guest = await page.context().newPage()
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  const send = async (text: string) => {
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
    await expect(guest.getByLabel('输入消息')).toHaveValue('')
  }
  if (split) {
    await send('我要退款')
    await expect(guest.locator('.portal-turn.assistant').last()).toContainText('订单号')
    await send(orderId)
  } else await send('退款 ' + orderId)
  await expect(guest.locator('.portal-turn.assistant').last()).toContainText('需人工审批')
  const initial = await state()
  expect(initial.tasks).toMatchObject([{ capabilityId, status: 'waiting_approval', attempts: 0 }])
  const task = initial.tasks[0]
  const path = prefix + '/studio#executions/' + task.id
  await page.goto(path)
  const approve = async () => {
    await button(page, '批准执行').click()
    await button(page, '确认批准执行').click()
    await expect(page.getByRole('dialog')).toBeHidden()
    await expect
      .poll(async () => (await state()).tasks[0].status)
      .not.toMatch(/^(waiting_approval|queued|running|verifying)$/)
    return (await state()).tasks[0]
  }
  return { state, task, guest, send, path, approve, api, post, prefix }
}

test('错单成功回执绝不展示，补号来源、会话、待核实列表和客户核实结果一致', async ({ page, peer }, info) => {
  const { state, task, guest, approve, prefix, api } = await setup(page, peer.url, true)
  const chat = await page.context().newPage()
  await chat.goto(prefix + '/studio#sessions/' + task.sessionId)
  await chat.locator('.tool-call button').first().click()
  const live = chat.getByRole('dialog', { name: '能力调用' })
  await expect(live).toBeVisible()
  await guest.setViewportSize({ width: 320, height: 720 })
  const current = await approve()
  await expect(guest.locator('.portal-turn.system').last()).toBeVisible()
  await guest.screenshot({ animations: 'disabled', path: info.outputPath('customer-initial.png') })
  expect(current).toMatchObject({
    status: 'uncertain',
    orderOperation: operation,
    attempts: 1,
    error: mismatch,
  })
  expect(peer.calls).toEqual([{ orderId, key: task.id }])
  await expect(live).toContainText('待核实')
  await expect(live).toContainText(mismatch)
  await chat.keyboard.press('Escape')
  const alert = chat.locator('.approve')
  await expect(alert).toContainText(orderId)
  await expect(alert).toContainText('待核实')
  await expect(chat.locator('.intent')).toContainText('待核实')
  await expect(chat.locator('.mini-trace')).toContainText('待核实结果')
  const customer = guest.locator('.portal-turn[data-outcome=uncertain]')
  await expect(customer).toContainText(orderId)
  await expect(customer).toContainText('暂勿重复提交')
  await expect(customer).not.toContainText('已退款')
  await expect(button(guest, '转人工')).toHaveAttribute('data-attention', 'true')
  await fit(guest.locator('.portal-stream'))
  await button(alert, '查看任务').click()
  await expect(chat).toHaveURL(prefix + '/studio#executions/' + task.id)
  await chat.close()
  await page
    .locator('.op-tabs')
    .getByRole('button', { name: /待核实/ })
    .click()
  const row = page.locator('.op-jobs.op-selectable')
  await expect(row).toContainText(orderId)
  await row.click()
  const detail = page.locator('.op-detail')
  await expect(detail).toContainText(mismatch)
  await expect(detail).not.toContainText(other)
  await expect(button(detail, '重试')).toHaveCount(0)
  await button(detail, '定位原话').press('Enter')
  const input = (await state()).sessions[0].messages.filter((m) => m.role === 'user').at(-1)!
  await expect(page).toHaveURL(prefix + '/studio#sessions/' + task.sessionId + '?message=' + input.id)
  await page.goBack()
  await expect(row).toHaveAttribute('aria-pressed', 'true')
  await button(detail, '核实订单结果').press('Enter')
  const review = dialog(page)
  await expect(review).toContainText('我要退款')
  await expect(review).toContainText(orderId)
  await expect(review).toContainText(mismatch)
  await expect(review).toContainText('不会重发请求')
  await expect(button(review, '确认核实结果')).toBeDisabled()
  await review.getByRole('radio', { name: '已执行', exact: true }).check()
  const save = button(review, '确认已执行')
  await review.getByLabel('核实依据').fill('  ')
  await expect(save).toBeDisabled()
  await review.getByLabel('核实依据').fill(basis)
  await page.screenshot({ animations: 'disabled', path: info.outputPath('review.png') })
  const reply = page.waitForResponse('**/api/tasks/' + task.id + '/reconcile')
  await save.press('Enter')
  const res = await reply
  expect(res.ok()).toBeTruthy()
  expect(res.request().postDataJSON()).toEqual({
    updatedAt: current.updatedAt,
    orderId,
    outcome: 'executed',
    note: basis,
  })
  await expect(review).toBeHidden()
  await expect(row).toHaveCount(0)
  await expect(detail.locator('.order-reviewed')).toContainText(basis)
  await expect(guest.locator('.portal-turn[data-outcome=executed]')).toContainText(
    '经人工核实，订单 ' + orderId + ' 的退款已执行。',
  )
  await expect(button(guest, '转人工')).not.toHaveAttribute('data-attention', 'true')
  await guest.reload()
  await expect(customer).toHaveCount(1)
  await expect(guest.locator('.portal-turn[data-outcome=executed]')).toHaveCount(1)
  const projected = await (await guest.request.get(api + '/client/state')).text()
  for (const hidden of [basis, other, mismatch, task.id]) expect(projected).not.toContain(hidden)
  await page.reload()
  await expect(detail.locator('.order-reviewed')).toContainText('已执行')
  await expect(detail.locator('.op-progress')).toContainText('已人工核实')
  await expect(button(detail, '核实订单结果')).toHaveCount(0)
  expect((await state()).tasks).toMatchObject([
    {
      status: 'completed',
      attempts: 1,
      reconciliation: { reason: mismatch, outcome: 'executed', note: basis },
    },
  ])
  expect(peer.calls).toHaveLength(1)
})

test('缺回执只允许管理员记录实际结果，英语窄屏可核实，旧页不能改写，未执行不重试', async ({
  page,
  peer,
  browser,
}, info) => {
  peer.result = {}
  const { state, task, guest, approve, api, path, post } = await setup(page, peer.url)
  const current = await approve()
  expect(current.status).toBe('uncertain')
  const password = randomUUID()
  await post('/auth/users', { name: 'operator', role: 'operator', password })
  const operator = await browser.newPage({
    baseURL: new URL(page.url()).origin,
    storageState: { cookies: [], origins: [] },
  })
  try {
    expect(
      (await operator.request.post(api + '/auth/login', { data: { name: 'operator', password } })).ok(),
    ).toBeTruthy()
    await operator.goto(path)
    await expect(operator.locator('.order-review')).toContainText('由管理员记录核实结果')
    await expect(button(operator, '核实订单结果')).toHaveCount(0)
    const old = await page.context().newPage()
    await old.goto(path)
    await button(old, '核实订单结果').click()
    await dialog(old).getByRole('radio', { name: '已执行', exact: true }).check()
    await dialog(old).getByLabel('核实依据').fill('稍后检查')
    const stale = old.getByRole('dialog').getByRole('button', { name: /^(确认已执行|Confirm executed)$/ })
    await expect(stale).toBeEnabled()
    await button(page, '外观与语言').click()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await button(page, 'Done').click()
    await page.setViewportSize({ width: 320, height: 720 })
    await button(page, 'Verify order outcome').click()
    const form = page.getByRole('dialog', { name: 'Verify order outcome' })
    await expect(form).toContainText('The receipt does not confirm the outcome.')
    await fit(form)
    await form.getByRole('radio', { name: 'Not executed', exact: true }).check()
    await form.getByLabel('Verification evidence').fill(basis)
    await expect(button(form, 'Confirm not executed')).toBeInViewport({ ratio: 1 })
    await page.screenshot({ animations: 'disabled', path: info.outputPath('review-mobile.png') })
    await button(form, 'Confirm not executed').click()
    await expect(form).toBeHidden()
    await expect(stale).toBeDisabled()
    await expect(old.getByRole('dialog').getByRole('alert')).toContainText(/已变化|changed/)
    await expect(page.locator('.order-reviewed')).toContainText('Not executed')
    await expect(
      page.locator('.op-detail').getByRole('button', { name: /^(Retry|Approve|Verify order outcome)$/ }),
    ).toHaveCount(0)
    await fit(page.locator('.op-detail'))
    await expect(guest.locator('.portal-turn[data-outcome=not_executed]')).toContainText(
      orderId + ' 的退款未执行。',
    )
    expect((await state()).tasks).toMatchObject([
      {
        id: task.id,
        status: 'failed',
        attempts: 1,
        reconciliation: { outcome: 'not_executed', note: basis },
      },
    ])
    expect(peer.calls).toEqual([{ orderId, key: task.id }])
  } finally {
    await operator.close()
  }
})

test('匹配本单的退款回执正常交付，不进入人工核实', async ({ page, peer }) => {
  peer.result = { orderId, operation, message: '已退款' }
  const { task, guest, approve } = await setup(page, peer.url)
  expect((await approve()).status).toBe('completed')
  await expect(guest.locator('.portal-turn.system').last()).toContainText(orderId)
  await expect(guest.locator('.portal-turn[data-outcome=uncertain]')).toHaveCount(0)
  await expect(button(page, '核实订单结果')).toHaveCount(0)
  expect(peer.calls).toEqual([{ orderId, key: task.id }])
})

test('待核实期间重复请求不新增审批，转人工保留客户草稿及原任务', async ({ page, peer }) => {
  peer.result = { orderId, operation: 'order.cancel', message: '已取消' }
  const { state, guest, task, send, approve } = await setup(page, peer.url)
  const current = await approve()
  expect(current).toMatchObject({ status: 'uncertain', error: '外部回执的操作不匹配。' })
  await expect(guest.locator('.portal-turn[data-outcome=uncertain]')).toContainText('暂勿重复提交')
  await send('退款 ' + orderId)
  await expect(guest.locator('.portal-turn.assistant').last()).toContainText('核实')
  expect((await state()).tasks).toHaveLength(1)
  const draft = '请核对原来的退款，我先等结果。'
  await guest.getByLabel('输入消息').fill(draft)
  await button(guest, '转人工').click()
  await expect(button(guest, '已转人工')).toBeVisible()
  await expect(guest.getByLabel('输入消息')).toHaveValue(draft)
  await button(guest, '发送').click()
  await expect(guest.locator('.portal-turn.user').last()).toContainText(draft)
  await button(page, '核实订单结果').click()
  const review = dialog(page)
  await review.getByRole('radio', { name: '未执行', exact: true }).check()
  await review.getByLabel('核实依据').fill(basis)
  await button(review, '确认未执行').click()
  await expect(guest.locator('.portal-turn[data-outcome=not_executed]')).toHaveCount(1)
  await expect(button(guest, '已转人工')).toBeVisible()
  expect((await state()).tasks).toHaveLength(1)
  expect(peer.calls).toEqual([{ orderId, key: task.id }])
})
