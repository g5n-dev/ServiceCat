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

async function setup(page: Page, url: string, checkFirst: boolean) {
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
  const flowId = 'review-chain'
  const steps = [
    '*',
    'intent=order.refund',
    ...(checkFirst ? ['order.query'] : []),
    capabilityId,
    'order.query',
    'logistics.query',
    '{{result}}',
  ]
  const nodes = steps.map((value, i) => ({
    id: 'n' + i,
    type: i === 0 ? 'trigger' : i === 1 ? 'condition' : i === steps.length - 1 ? 'reply' : 'capability',
    value,
    label: '步骤' + i,
    x: i * 230,
    y: 80,
  }))
  await post('/flows', {
    id: flowId,
    name: '退款并查询物流',
    enabled: true,
    nodes: [
      ...nodes,
      { id: 'read', type: 'capability', label: '查询', value: 'order.query', x: 460, y: 240 },
    ],
    edges: [
      ...nodes.slice(1).map((n, i) => ({
        id: 'e' + i,
        source: nodes[i].id,
        target: n.id,
        ...(i === 1 && { branch: 'yes' }),
      })),
      { id: 'read-entry', source: 'n1', target: 'read', branch: 'no' },
      { id: 'read-reply', source: 'read', target: nodes.at(-1)!.id },
    ],
  })
  await post('/agents', {
    ...agent,
    flowId,
    capabilityIds: [...new Set([...agent.capabilityIds, capabilityId, 'order.query', 'logistics.query'])],
  })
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

  await send('我要退款')
  await expect(guest.locator('.portal-turn.assistant').last()).toContainText('订单号')
  await send(orderId)

  await expect(guest.locator('.portal-turn.assistant').last()).toContainText('需人工审批')
  const initial = await state()
  const task = initial.tasks.find((t) => t.capabilityId === capabilityId)!
  const studio = prefix + '/studio#'
  if (checkFirst) {
    const first = initial.tasks.find((t) => t.id === task.dependsOn)!
    expect(first.capabilityId).toBe('order.query')
    await post('/tasks/' + first.id + '/approve', {})
    await expect
      .poll(async () => (await state()).tasks.find((t) => t.id === first.id)?.status)
      .toBe('completed')
  }
  await expect
    .poll(async () => (await state()).tasks.find((t) => t.id === task.id)?.status)
    .toBe('waiting_approval')
  await page.goto(studio + 'executions/' + task.id)
  await button(page, '批准执行').click()
  await button(page, '确认批准执行').click()
  await expect(guest.locator('.portal-turn[data-outcome=uncertain]')).toContainText(orderId)
  const pending = await state()
  const stopped = pending.tasks.filter((t) => t.status === 'cancelled')
  expect(stopped).toHaveLength(2)
  expect(
    pending.sessions.find((s) => s.id === task.sessionId)?.intents.find((i) => i.id === task.intentId)
      ?.status,
  ).toBe('uncertain')
  return { guest, state, studio, task, stopped, api, post, send }
}

for (const outcome of ['executed', 'not_executed'] as const) {
  test('订单核实后不会将后续步骤的取消误作退款撤回 · ' + outcome, async ({ page, peer }, info) => {
    test.setTimeout(60000)
    const { guest, state, studio, task, stopped, api, send } = await setup(
      page,
      peer.url,
      outcome === 'executed',
    )
    const detail = page.locator('.op-detail')
    const label = outcome === 'executed' ? '已执行' : '未执行'
    const chat = await page.context().newPage()
    await chat.goto(studio + 'sessions/' + task.sessionId)
    const summary = detail.locator('.order-flow')
    await expect(summary).toContainText('待人工核实')
    await expect(summary).toContainText('后续步骤已停止')
    await expect(summary).toContainText(orderId)
    await expect(chat.locator('.order-flow')).toContainText('待人工核实')
    const trace = await page.context().newPage()
    await trace.goto(studio + 'trace/' + task.sessionId)
    await button(trace, '会话回放').click()
    const replay = trace.locator('.op-replay')
    const prior = replay.getByRole('button', { name: /待人工核实/ })
    await prior.click()
    await expect(replay.locator('section')).toContainText('暂勿重复提交')
    await expect(button(page, '核实订单结果')).toBeVisible()
    await page.screenshot({ animations: 'disabled', path: info.outputPath('pending.png') })
    await button(page, '核实订单结果').click()
    const form = dialog(page)
    await form.getByRole('radio', { name: label, exact: true }).check()
    await form.getByLabel('核实依据').fill(basis)
    await button(form, '确认' + label).click()
    await expect(guest.locator('.portal-turn[data-outcome=' + outcome + ']')).toContainText(label)
    await expect(summary).toContainText('已核实 · ' + label)
    await expect(chat.locator('.order-flow')).toContainText('已核实 · ' + label)
    await expect(chat.locator('body')).not.toContainText(basis)
    await page.screenshot({ animations: 'disabled', path: info.outputPath('review.png') })
    await chat.screenshot({ animations: 'disabled', path: info.outputPath('live.png') })
    const after = await state()
    const session = after.sessions.find((s) => s.id === task.sessionId)!
    expect(session.intents.find((t) => t.id === task.intentId)?.status).toEqual(
      outcome === 'executed' ? 'partial' : 'failed',
    )
    await expect(guest.locator('.portal-turn[data-outcome=' + outcome + ']')).toContainText('后续步骤已停止')
    await expect(guest.locator('body')).not.toContainText(basis)
    await guest.setViewportSize({ width: 320, height: 740 })
    await fit(guest.locator('.portal-stream'))
    await expect(guest.locator('.portal-turn[data-outcome=' + outcome + ']')).toBeInViewport({ ratio: 0.95 })
    await guest.screenshot({ animations: 'disabled', path: info.outputPath('customer.png') })
    const refresh = button(trace, '查看最新核实结果')
    await expect(refresh).toBeVisible()
    await expect(replay.locator('section')).toContainText('暂勿重复提交')
    await refresh.press('Enter')
    await expect(replay.locator('section')).toContainText('已核实 · ' + label)
    await expect(replay.locator('section')).toContainText('后续步骤已停止')
    await expect(replay).not.toContainText(basis)
    expect(JSON.stringify(await (await guest.request.get(api + '/client/state')).json())).not.toContain(basis)
    await trace.screenshot({ animations: 'disabled', path: info.outputPath('replay.png') })
    await prior.click()
    await expect(replay.locator('section')).toContainText('暂勿重复提交')
    if (outcome === 'executed') {
      await trace.keyboard.press('Escape')
      await trace.goto(studio + 'insights')
      await trace.locator('.ad-insight-legend button').filter({ hasText: '部分完成' }).click()
      await expect(trace.locator('.ad-intent')).toContainText('订单操作已执行，后续步骤已停止。')
    }
    await trace.close()
    await button(detail, '查看分支图').click()
    const graph = page.getByRole('dialog', { name: '审批分支图' })
    await graph.locator('.ad-node').filter({ hasText: '物流查询' }).click()
    await expect(graph.locator('.ad-inspect .order-flow')).toContainText('已核实 · ' + label)
    await expect(graph.locator('.ad-inspect')).not.toContainText('前置任务未完成')
    await page.keyboard.press('Escape')
    await button(detail, '查看已停止的步骤').press('Enter')
    const first = stopped.find((t) => t.dependsOn === task.id)!
    await expect(page).toHaveURL(studio + 'executions/' + first.id)
    await expect(summary).toContainText('已核实 · ' + label)
    await expect(detail).not.toContainText('前置任务未完成')
    await button(detail, '查看订单操作').click()
    await expect(page).toHaveURL(studio + 'executions/' + task.id)
    await expect(detail).toContainText(basis)
    const input = session.messages.findLast((m) => m.role === 'user')!
    await chat.goto(studio + 'quality/' + input.id + '?tab=metrics')
    await expect(chat.locator('.td-bar')).toContainText(outcome === 'executed' ? '部分完成' : '异常')
    await expect(chat.locator('.tm-node .order-flow')).toContainText('已核实 · ' + label)
    await button(chat, '分支回放').click()
    const branch = chat.getByRole('dialog', { name: '分支回放' })
    const actual = branch.getByRole('region', { name: '会话任务记录' })
    await expect(actual.locator('.order-flow')).toContainText('已核实 · ' + label)
    await button(branch, '沙盒回放').click()
    const hypothetical = branch.getByRole('article', { name: '原话重演' })
    await expect(hypothetical).toContainText('待审批，未模拟执行')
    await expect(hypothetical).not.toContainText('已核实')
    await expect(branch).not.toContainText(basis)
    await chat.setViewportSize({ width: 320, height: 740 })
    await fit(branch)
    await send('退款 ' + orderId + ' 处理了吗？')
    const receipt = guest.locator('.portal-turn.assistant').last()
    await expect(receipt).toContainText(orderId)
    await expect(receipt).toContainText('退款' + label)
    await expect(receipt).toContainText('后续步骤已停止')
    const inquiry = (await state()).sessions.find((s) => s.id === task.sessionId)!.intents.at(-1)!
    expect(inquiry).toMatchObject({
      type: 'order.query',
      status: 'completed',
      inquiryFor: operation,
      inquiryIntentId: task.intentId,
    })
    await chat.setViewportSize({ width: 1440, height: 900 })
    await chat.goto(studio + 'sessions/' + task.sessionId)
    await button(chat, '查看引用的订单操作').press('Enter')
    await expect(chat).toHaveURL(studio + 'executions/' + task.id)
    await chat.goto(studio + 'quality/' + inquiry.messageId + '?tab=metrics')
    await expect(button(chat, '查看引用的订单操作')).toBeVisible()
    await chat.close()
    await button(page, '外观与语言').click()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await button(page, 'Done').click()
    await page.setViewportSize({ width: 320, height: 740 })
    await expect(summary).toContainText(
      outcome === 'executed' ? 'Verified · Executed' : 'Verified · Not executed',
    )
    await expect(summary).toContainText('2 later steps')
    await summary.scrollIntoViewIfNeeded()
    await fit(detail)
    await page.screenshot({ animations: 'disabled', path: info.outputPath('mobile.png') })
    expect(after.tasks.filter((t) => t.status === 'cancelled')).toEqual(stopped)
    expect((await state()).tasks).toEqual(after.tasks)
    expect(peer.calls).toEqual([{ orderId, key: task.id }])
  })
}

test('坐席只能看到该订单的核实结果，客户和坐席都不会收到核实依据', async ({ page, peer, browser }, info) => {
  const { guest, studio, task, api, post } = await setup(page, peer.url, false)
  const name = '值班坐席'
  const password = randomUUID()
  await post('/auth/users', { role: 'agent', name, password })
  const desk = await browser.newPage({
    baseURL: new URL(page.url()).origin,
    storageState: { cookies: [], origins: [] },
  })
  try {
    const signedIn = await desk.request.post(api + '/auth/login', { data: { name, password } })
    expect(signedIn.ok()).toBeTruthy()
    await desk.goto(studio)
    await desk.getByLabel('搜索会话').fill(task.sessionId)
    await desk.locator('.sc-contact').click()
    await expect(desk.locator('.sc-system[data-outcome=uncertain]')).toContainText('待人工核实')
    await button(page, '核实订单结果').click()
    await dialog(page).getByRole('radio', { name: '已执行', exact: true }).check()
    await dialog(page).getByLabel('核实依据').fill(basis)
    await button(dialog(page), '确认已执行').click()
    const receipt = desk.locator('.sc-system[data-outcome=executed]')
    await expect(receipt).toContainText('已核实 · 已执行')
    await expect(receipt).toContainText(orderId)
    await expect(receipt).toContainText('后续步骤已停止')
    await expect(guest.locator('.portal-turn[data-outcome=executed]')).toContainText('后续步骤已停止')
    await desk.screenshot({ animations: 'disabled', path: info.outputPath('desk.png') })
    for (const [actor, path] of [
      [desk, '/state'],
      [guest, '/client/state'],
    ] as const) {
      const projection = await actor.request.get(api + path)
      expect(projection.ok()).toBeTruthy()
      const body = await projection.text()
      expect(body).toContain(orderId)
      expect(body).not.toContain(basis)
      expect(body).not.toContain(other)
      await expect(actor.locator('body')).not.toContainText(basis)
    }
    expect(peer.calls).toEqual([{ orderId, key: task.id }])
  } finally {
    await desk.close()
  }
})
