import { test, expect, type Page, type Locator } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const a = 'SC20260518'
const b = 'SC20260519'

async function chat(page: Page) {
  const { prefix } = await newWorkspace(page)
  const state = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
  const guest = await page.context().newPage()
  await guest.setViewportSize({ width: 320, height: 740 })
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  const replies = guest.locator('.portal-turn.assistant')
  const send = async (text: string, manual = false) => {
    const before = await replies.count()
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
    await expect(guest.getByLabel('输入消息')).toHaveValue('')
    if (!manual) await expect(replies).toHaveCount(before + 1)
    return replies.last()
  }
  return { state, guest, send, prefix }
}

test('转人工再恢复，发给坐席的申请不进入 AI 回放，裸号查询不重开旧退款', async ({ page }, info) => {
  const { state, guest, send, prefix } = await chat(page)
  await send('申请退款')
  await send('退款进度 ' + a + '，退款进度 ' + b)
  await expect(await send('再说一遍')).toContainText('多项结果')
  await button(guest, '转人工').click()
  await expect(button(guest, '已转人工')).toBeVisible()
  const manual = '申请退款，请坐席先核对资料'
  await send(manual, true)
  const s = (await state()).sessions[0]
  expect(s.status).toBe('human')
  expect(
    (await page.request.post(prefix + '/api/sessions/' + s.id + '/resume', { data: {} })).ok(),
  ).toBeTruthy()
  await expect(button(guest, '转人工')).toBeVisible()
  await guest.reload()
  await expect(guest.locator('.portal-turn.user').last()).toContainText(manual)
  const reply = await send(b)
  await expect(reply).not.toContainText(/需人工审批|退款/)
  const now = await state()
  const last = now.sessions[0].messages.findLast((m) => m.role === 'user')!
  expect(now.tasks.map((job) => job.capabilityId)).toEqual(['order.query'])
  await page.goto(prefix + '/studio#quality/' + last.id + '?tab=metrics')
  await button(page, '分支回放').click()
  const dialog = page.getByRole('dialog', { name: '分支回放' })
  await button(dialog, '沙盒回放').click()
  const original = dialog.getByRole('article', { name: '原话重演' })
  await expect(original).toContainText(b)
  await expect(original).not.toContainText(/申请退款|需人工审批/)
  await expect(dialog).not.toContainText(manual)
  await page.screenshot({ animations: 'disabled', path: info.outputPath('handoff-branch.png') })
  expect((await state()).tasks).toEqual(now.tasks)
  await expect(await send('我确认重新申请退款 ' + a)).toContainText('需人工审批')
  expect((await state()).tasks.filter((j) => j.capabilityId === 'order.refund')).toMatchObject([
    { status: 'waiting_approval', attempts: 0, input: { orderId: a } },
  ])
})

test('同单两次申请，按序号撤回只关闭第二笔审批，旧确认窗口立即失效', async ({ page }, info) => {
  const { state, guest, send, prefix } = await chat(page)
  await send('退款 ' + a)
  await send('撤回退款 ' + a)
  await send('退款 ' + a)
  const [second, first] = (await state()).tasks
  expect(first.status).toBe('cancelled')
  expect(second.status).toBe('waiting_approval')
  await page.goto(prefix + '/studio#executions/' + second.id)
  await button(page, '批准执行').click()
  const dialog = page.getByRole('dialog')
  const confirm = button(dialog, '确认批准执行')
  await expect(confirm).toBeEnabled()
  await expect(await send('撤回第一笔退款 ' + a)).toContainText('未变更')
  await expect(confirm).toBeEnabled()
  await expect(await send('第一笔退款 ' + a + ' 还有效吗？')).toContainText('第1笔申请')
  await expect(await send('第二笔退款 ' + a + ' 处理了吗？')).toContainText('第2笔申请')
  await expect(confirm).toBeEnabled()
  await expect(await send('撤回第二笔退款 ' + a)).toContainText('已撤回')
  await expect(confirm).toBeDisabled()
  await expect(dialog).toContainText('当前操作已失效')
  await guest.reload()
  await expect(guest.locator('.portal-turn.assistant').last()).toContainText('已撤回')
  await guest.screenshot({ animations: 'disabled', path: info.outputPath('withdraw.png') })
  expect((await state()).tasks).toMatchObject([
    { id: second.id, status: 'cancelled', attempts: 0 },
    { id: first.id, status: 'cancelled', attempts: 0 },
  ])
})

test('并列单号的回执都显示业务结果，连续补号不创建退款审批', async ({ page }) => {
  const { state, send, guest } = await chat(page)
  await send('申请退款')
  const reply = await send('请查询 ' + a + ' 和 ' + b + ' 的改址进度')
  for (const id of [a, b]) await expect(reply).toContainText(id + ' 的修改收货地址记录')
  await expect(reply).not.toContainText('当前状态为')
  await expect(await send('再说一遍')).toContainText('多项结果')
  await expect(await send(b)).toContainText(b + ' 的修改收货地址记录')
  await guest.reload()
  await expect(guest.locator('.portal-turn.assistant').last()).toContainText(b + ' 的修改收货地址记录')
  await expect(await send(a)).not.toContainText('需人工审批')
  const now = await state()
  expect(now.tasks.every((t) => t.capabilityId === 'order.query')).toBe(true)
  expect(now.sessions[0].intents.filter((i) => i.inquiryFor).map((i) => i.entities.orderId)).toEqual([
    a,
    b,
    b,
  ])
})

test('两单都待审，询问被拒原因保留审批，明确拒绝乙只关闭乙的确认框，甲单仍能完成', async ({ page }, info) => {
  const { state, send, guest, prefix } = await chat(page)
  const initial = await state()
  await expect(await send('申请退款 ' + a)).toContainText('需人工审批')
  await expect(await send('申请退款 ' + b)).toContainText('需人工审批')
  const [refused, kept] = (await state()).tasks
  expect([refused.input.orderId, kept.input.orderId]).toEqual([b, a])
  const execution = prefix + '/studio#executions/'
  await page.goto(execution + refused.id)
  await button(page, '批准执行').click()
  const dialog = page.getByRole('dialog')
  const approve = button(dialog, '确认批准执行')
  await expect(approve).toBeEnabled()
  await expect(await send('退款 ' + b + ' 为什么被拒绝了？')).toContainText('需人工审批')
  await expect(approve).toBeEnabled()
  await send('退款 ' + a + ' 需要手续费吗？')
  await expect(await send('我没同意退款，查一下 ' + a + ' 的物流')).toContainText(a)
  await expect(approve).toBeEnabled()
  const reply = await send('我没答应退款 ' + b + '，我想查' + a + '的物流')
  await expect(reply).toContainText('已撤回')
  await expect(reply).toContainText(b)
  await expect(reply).toContainText(a)
  await expect(approve).toBeDisabled()
  await expect(dialog).toContainText('当前操作已失效')
  const mid = await state()
  expect(mid.orders).toEqual(initial.orders)
  expect(mid.tasks.filter((j) => j.capabilityId === 'order.refund')).toMatchObject([
    { id: refused.id, status: 'cancelled', attempts: 0 },
    { id: kept.id, status: 'waiting_approval', attempts: 0 },
  ])
  expect(mid.tasks.filter((j) => j.capabilityId === 'logistics.query').map((j) => j.input.orderId)).toEqual([
    a,
    a,
  ])
  await guest.reload()
  await expect(guest.locator('.portal-turn.assistant').last()).toContainText('已撤回')
  await guest.screenshot({ animations: 'disabled', path: info.outputPath('refused-only.png') })
  await page.goto(execution + kept.id)
  await page.reload()
  await button(page, '批准执行').click()
  await expect(dialog).toContainText(a)
  await approve.click()
  await expect.poll(async () => (await state()).tasks.find((j) => j.id === kept.id)?.status).toBe('completed')
  const after = await state()
  expect(after.tasks.find((j) => j.id === refused.id)).toMatchObject({ status: 'cancelled', attempts: 0 })
  expect(after.tasks.find((j) => j.id === kept.id)).toMatchObject({ status: 'completed', attempts: 1 })
  if (!initial.orders || !after.orders) throw new Error('订单列表缺失')
  for (const id of [a, b]) {
    expect(initial.orders.some((o) => o.id === id)).toBe(true)
    expect(after.orders.some((o) => o.id === id)).toBe(true)
  }
  expect(after.orders.find((o) => o.id === b)).toEqual(initial.orders.find((o) => o.id === b))
  expect(after.orders.find((o) => o.id === a)).not.toEqual(initial.orders.find((o) => o.id === a))
})
