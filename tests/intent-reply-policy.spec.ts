import { expect, test, type Page } from '@playwright/test'
import type { Flow, State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const promise = '退款成功，3 天内到账。'
const refund = '退款 SC20260519'
const cancel = '取消订单 SC20260518'
async function fixture(
  page: Page,
  other: 'reply' | 'model' | 'handoff' = 'reply',
  afterRefund: 'reply' | 'handoff' = 'reply',
) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function post(path: string, data: object) {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), path).toBeTruthy()
    return r.json()
  }
  const flow: Flow = {
    id: 'order-probe',
    name: '回执与澄清',
    enabled: true,
    nodes: [
      { id: 'trigger', type: 'trigger', value: '*', label: '入口', x: 0, y: 80 },
      { id: 'branch', type: 'condition', value: 'intent=order.refund', label: '退款分支', x: 240, y: 80 },
      { id: 'call', type: 'capability', value: '', label: '订单能力', x: 480, y: 0 },
      { id: 'refund', type: afterRefund, value: promise, label: '客户回复', x: 3600, y: 0 },
      { id: 'other', type: other, value: '已成功取消订单。', label: '客户回复', x: 480, y: 180 },
    ],
    edges: [
      { id: 'one', source: 'trigger', target: 'branch' },
      { id: 'two', source: 'branch', target: 'call', branch: 'yes' },
      { id: 'three', source: 'call', target: 'refund' },
      { id: 'four', source: 'branch', target: 'other', branch: 'no' },
    ],
  }
  const agent = (await state()).agents.find((a) => a.id === 'mia')!
  await post('/flows', flow)
  await post('/agents', { ...agent, flowId: flow.id })
  await page.goto(prefix + '/studio#flow/' + flow.id)
  await button(page, '调试').click()
  const input = page.getByLabel('用户输入')
  const panel = page.locator('.st-reply-policy')
  const preview = async (text: string) => {
    await input.fill(text)
    await button(page, '运行预览').click()
    await expect(page.locator('.st-trace-detail')).toBeVisible()
  }
  async function send(text: string) {
    const { id } = await post('/sessions', { agentId: 'mia', channel: 'chat' })
    await post('/sessions/' + id + '/messages', { text })
    return id
  }
  return { state, input, panel, preview, send, prefix, flow }
}

test('订单模板提示折叠外可见，审批按工具回执回复，定位后可修改、复测并保存', async ({ page }) => {
  const { state, input, panel, preview, send, prefix, flow } = await fixture(page)
  await preview(refund)
  await expect(panel).toContainText('改用实际回执')
  await expect(panel).toContainText('{{result}}')
  await expect(page.locator('.st-trace-detail details')).not.toHaveAttribute('open', '')
  expect((await state()).tasks).toHaveLength(0)
  const id = await send(refund)
  const job = (await state()).tasks.find((t) => t.sessionId === id)!
  expect(job.status).toBe('waiting_approval')
  const admin = await page.context().newPage()
  await admin.goto(prefix + '/studio#executions/' + job.id)
  await button(admin, '批准执行').click()
  await button(admin, '确认批准执行').click()
  const messages = async () => (await state()).sessions.find((s) => s.id === id)!.messages.map((m) => m.text)
  await expect.poll(messages).toContain('订单 SC20260519 已退款。')
  expect(await messages()).not.toContain(promise)
  await admin.close()
  await panel.getByRole('button').press('Enter')
  const field = page.getByLabel('回复模板')
  await expect(field).toBeFocused()
  await expect(field).toHaveValue(promise)
  await expect(field).toHaveAccessibleDescription(/\{\{result\}\}/)
  await expect(page.locator('.react-flow__node[data-id="refund"] .is-selected')).toHaveCount(1)
  await expect
    .poll(async () => (await page.locator('.react-flow__node[data-id="refund"]').boundingBox())?.width ?? 0)
    .toBeGreaterThan(140)
  await expect(button(page, '撤销')).toBeDisabled()
  await field.fill('{{result}}')
  await button(page, '调试').click()
  await expect(input).toHaveValue(refund)
  await expect(panel).toHaveCount(0)
  await expect(page.locator('.st-visited')).toHaveCount(0)
  await button(page, '运行预览').click()
  await expect(page.locator('.st-trace-detail')).toContainText('需审批')
  await expect(panel).toHaveCount(0)
  await button(page, '保存流程').click()
  await expect
    .poll(
      async () =>
        (await state()).flows.find((f) => f.id === flow.id)?.nodes.find((n) => n.id === 'refund')?.value,
    )
    .toBe('{{result}}')
})

test('同名回复节点按分支定位，英文窄屏切换和编辑输入不残留上个策略', async ({ page }) => {
  const { panel, preview, state } = await fixture(page)
  await preview('查订单 SC20260518，退款 SC20260519')
  await page.getByRole('radio', { name: /order\.refund/ }).check()
  await expect(panel).toContainText('改用实际回执')
  await page.getByRole('radio', { name: /order\.query/ }).check()
  await expect(panel).toContainText('本次未查询订单状态')
  await expect(panel).not.toContainText('改用实际回执')
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await page.setViewportSize({ width: 320, height: 720 })
  await expect(panel).toContainText('Order status was not checked')
  await expect(panel).toContainText('{{result}}')
  expect(
    await page.locator('.st-preview').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1)
  await panel.getByRole('button', { name: /Open reply node/ }).press('Enter')
  await expect(page.getByLabel('Reply template')).toHaveValue('已成功取消订单。')
  await expect(page.getByLabel('Reply template')).toBeFocused()
  await button(page, 'Debug').click()
  await button(page, 'Run preview').click()
  await expect(panel).toContainText('actual receipt')
  await page.getByLabel('User input').fill('你好')
  await expect(panel).toHaveCount(0)
  await expect(page.locator('.st-visited')).toHaveCount(0)
  expect((await state()).tasks).toHaveLength(0)
})

for (const node of ['reply', 'model', 'handoff'] as const)
  test('无订单调用的 ' + node + ' 分支明确反馈替代原因并准确定位', async ({ page }) => {
    const { panel, preview, state, send } = await fixture(page, node)
    await preview(cancel)
    const transfer = node === 'handoff'
    await expect(panel).toContainText(transfer ? '仅发送转接确认' : '本次未执行订单变更')
    const id = await send(cancel)
    const snapshot = await state()
    const customer = snapshot.sessions.find((s) => s.id === id)!
    expect(customer.messages.map((m) => m.text)).toContain(
      transfer ? '已转交人工客服。' : '本次未执行订单变更，请核实订单号和办理条件。',
    )
    expect(customer.messages.map((m) => m.text)).not.toContain('已成功取消订单。')
    expect(snapshot.tasks).toHaveLength(0)
    await panel.getByRole('button').click()
    const field = page.getByLabel(transfer ? '转接说明' : node === 'model' ? '附加提示词' : '回复模板')
    await expect(field).toBeFocused()
    await expect(field).toHaveValue('已成功取消订单。')
    await expect(page.locator('.react-flow__node[data-id="other"] .is-selected')).toHaveCount(1)
  })

test('只有查询意图而没有工具时提示模型只能追问或引导转人工', async ({ page }) => {
  const { panel, preview } = await fixture(page, 'model')
  await preview('查订单 SC20260518')
  await expect(panel).toContainText('未查询订单，模型仅可补问或引导转人工。')
  await panel.getByRole('button').click()
  await expect(page.getByLabel('附加提示词')).toBeFocused()
})

test('有订单操作时提示末步成功后才转接，批准后客户收到退款回执及一次转接确认', async ({ page }) => {
  const { panel, preview, send, state, prefix } = await fixture(page, 'reply', 'handoff')
  await preview(refund)
  await expect(panel).toContainText('末步成功后转接')
  const id = await send(refund)
  const session = async () => (await state()).sessions.find((s) => s.id === id)!
  expect((await session()).status).toBe('active')
  const job = (await state()).tasks.find((t) => t.sessionId === id)!
  await page.goto(prefix + '/studio#executions/' + job.id)
  await button(page, '批准执行').click()
  await button(page, '确认批准执行').click()
  await expect.poll(async () => (await session()).status).toBe('human')
  expect((await session()).messages.slice(-2).map((m) => m.text)).toEqual([
    '订单 SC20260519 已退款。',
    '已转交人工客服。',
  ])
  expect(
    (await state()).events.filter((e) => e.sessionId === id && e.type === 'session.handoff'),
  ).toHaveLength(1)
})

test('预览定位远端同名节点后旋转屏幕，画布仍对准所选节点，关闭动效直接到位', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const { panel, preview, state } = await fixture(page)
  await preview(refund)
  const edges = page.locator('.react-flow__edge.st-visited .react-flow__edge-path')
  // Horizontal paths have zero bounding-box height. Verify their actual
  // geometry, including the selected branch with a vertical offset.
  await expect(edges).toHaveCount(3)
  await expect(page.getByTestId('rf__edge-two').locator('.react-flow__edge-path')).toBeVisible()
  expect(
    await edges.evaluateAll((paths) => paths.every((path) => (path as SVGPathElement).getTotalLength() > 0)),
  ).toBe(true)
  await expect(edges.first()).toHaveCSS('animation-name', 'none')
  await expect(page.locator('.react-flow__edge.st-visited.animated')).toHaveCount(0)
  await panel.getByRole('button').press('Enter')
  const node = page.locator('.react-flow__node[data-id="refund"]')
  await expect(page.getByLabel('回复模板')).toHaveValue(promise)
  const readable = async () => {
    const box = await node.boundingBox()
    const canvas = await page.locator('.st-canvas').boundingBox()
    return (
      !!box &&
      !!canvas &&
      box.width > 140 &&
      Math.abs(box.x + box.width / 2 - canvas.x - canvas.width / 2) < 4 &&
      Math.abs(box.y + box.height / 2 - canvas.y - canvas.height / 2) < 4
    )
  }
  await expect.poll(readable).toBe(true)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.locator('.st-palette')).toHaveCount(0)
  await expect(node.locator('.is-selected')).toHaveCount(1)
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(page.locator('.st-palette')).toBeVisible()
  await expect.poll(readable).toBe(true)
  await expect(page.getByLabel('回复模板')).toHaveValue(promise)
  await expect(button(page, '撤销')).toBeDisabled()
  expect((await state()).tasks).toHaveLength(0)
})
