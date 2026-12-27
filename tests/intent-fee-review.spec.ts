import { test, expect, type Locator, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (el: Page | Locator, name: string) => el.getByRole('button', { name, exact: true })
const fits = async (el: Locator) =>
  expect(await el.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
const answer = '退款手续费按每笔三元计收。'
const inquiry = '退款 SC20260519，需要手续费吗？'
const apply = '费用已确认，请退款 SC20260519'
const withdrawn = '顾客已撤回本次费用授权。'
function gate() {
  let release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, ready }
}
async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const read = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const publish = async (content: string) => {
    const r = await page.request.put(api + '/knowledge/tenant/documents/fee', {
      data: { title: '退款手续费', keywords: ['退款', '手续费'], content, publish: true },
    })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  await publish(answer)
  const guest = await page.context().newPage()
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  const replies = guest.locator('.portal-turn.assistant')
  async function send(text: string) {
    const n = await replies.count()
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(replies).toHaveCount(n + 1)
    return replies.last()
  }
  await expect(await send(inquiry)).toContainText(answer)
  await expect(await send(apply)).toContainText('需人工审批')
  const job = (await read()).tasks.find((t) => t.capabilityId === 'order.refund')!
  const current = async () => (await read()).tasks.find((t) => t.id === job.id)
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto(prefix + '/studio#executions/' + job.id)
  const panel = page.locator('.ad-preview')
  const dialog = page.getByRole('dialog')
  const approve = button(panel, '批准执行')
  await expect(approve).toBeEnabled()
  return { current, publish, send, panel, dialog, approve }
}

test('确认核价慢时关闭弹窗，不能复用旧成功；后到的成功也不能覆盖撤回', async ({ page }, info) => {
  const { current, panel, dialog, approve } = await setup(page)
  const requests = [gate(), gate()]
  const sent = gate()
  let count = 0
  await page.route('**/fee-quote', async (route) => {
    const n = count++
    const res = await route.fetch()
    if (n === 0) sent.release()
    await requests[n]?.ready
    if (n === 0) return route.fulfill({ response: res })
    // Simulate the server's historical withdrawal verdict for the latest check.
    await route.fulfill({ response: res, json: { valid: false, reason: 'withdrawn', checkedAt: Date.now() } })
  })
  try {
    await approve.press('Enter')
    await sent.ready
    await expect(dialog).toContainText('正在核对原报价')
    await button(dialog, '返回').press('Enter')
    await expect.poll(() => count).toBe(2)
    await page.screenshot({ path: info.outputPath('checking.png'), animations: 'disabled' })
    await expect(approve).toBeDisabled()
    await expect(panel).toContainText('正在核对原报价')
    await expect(panel).toBeFocused()
    requests[1].release()
    await expect(panel).toContainText(withdrawn)
    requests[0].release()
    await expect(panel).toContainText(answer)
    await expect(approve).toBeDisabled()
    await fits(panel)
    await page.screenshot({ path: info.outputPath('withdrawn.png'), animations: 'disabled' })
    await button(panel, '取消任务').press('Enter')
    await expect(dialog).toContainText(withdrawn)
    await button(dialog, '确认取消任务').click()
    await expect.poll(async () => (await current())?.status).toBe('cancelled')
    await expect(panel).toBeFocused()
    expect((await current())?.attempts).toBe(0)
  } finally {
    for (const r of requests) r.release()
  }
})

test('英文确认框收到历史撤回判定，关闭后仍不能批准，取消入口保留', async ({ page }, info) => {
  const { panel, dialog, current } = await setup(page)
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await expect(button(panel, 'Approve')).toBeEnabled()
  await page.route('**/fee-quote', (route) =>
    route.fulfill({ json: { valid: false, reason: 'withdrawn', checkedAt: Date.now() } }),
  )
  await button(panel, 'Approve').click()
  await expect(dialog).not.toContainText('Checking the original quote')
  await expect(button(dialog, 'Confirm approval')).toBeDisabled()
  await page.screenshot({ path: info.outputPath('withdrawn-en.png'), animations: 'disabled' })
  await expect(dialog).toContainText('withdrew consent')
  await expect(dialog).not.toContainText('no longer valid')
  await expect(dialog).toContainText(answer)
  await fits(dialog)
  await page.keyboard.press('Escape')
  await expect(panel).toContainText('withdrew consent')
  await expect(button(panel, 'Approve')).toBeDisabled()
  await expect(button(panel, 'Cancel task')).toBeEnabled()
  await expect(panel).toBeFocused()
  expect(await current()).toMatchObject({ status: 'waiting_approval', attempts: 0 })
})

test('已聚焦确认按钮时顾客真实撤回，明确任务已取消且未执行，关闭后恢复焦点', async ({ page }, info) => {
  const { panel, approve, dialog, current, send } = await setup(page)
  await approve.click()
  const submit = button(dialog, '确认批准执行')
  await expect(submit).toBeEnabled()
  await submit.focus()
  await expect(await send('我撤回对 SC20260519 这笔手续费的确认')).toContainText('SC20260519')
  await expect(submit).toBeDisabled()
  await page.screenshot({ path: info.outputPath('cancelled.png'), animations: 'disabled' })
  await expect(dialog).toContainText('此任务已取消，未执行。')
  await expect(dialog).not.toContainText('请取消待办')
  await expect(button(dialog, '返回')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(0)
  await expect(panel).toBeFocused()
  expect(await current()).toMatchObject({ status: 'cancelled', attempts: 0 })
})

test('真实变价刷新先完成，旧核价回包不得覆盖新判定或使确认恢复', async ({ page }, info) => {
  const { panel, dialog, current, publish, approve } = await setup(page)
  const old = gate()
  let checked = false,
    late = false
  const updated = '退款手续费按每笔七元计收。'
  // Delay delivery of one real success. The invalidation and the new verdict
  // are produced by publishing a new revision through the local API.
  await page.route('**/fee-quote', async (route) => {
    if (checked) return route.continue()
    const response = await route.fetch()
    checked = (await response.json()).valid === true
    await old.ready
    try {
      await route.fulfill({ response })
    } finally {
      late = true
    }
  })
  try {
    await approve.press('Enter')
    const submit = button(dialog, '确认批准执行')
    await expect.poll(() => checked).toBe(true)
    await expect(submit).toBeDisabled()
    await publish(updated)
    await expect(dialog).toContainText('原报价已失效')
    old.release()
    await expect.poll(() => late).toBe(true)
    await expect(dialog).toContainText(answer)
    await expect(dialog).not.toContainText(updated)
    await expect(dialog).not.toContainText(withdrawn)
    await expect(submit).toBeDisabled()
    await button(dialog, '返回').press('Enter')
    await expect(panel).toContainText('原报价已失效')
    await expect(approve).toBeDisabled()
    await expect(panel).toBeFocused()
    await page.screenshot({ path: info.outputPath('changed.png'), animations: 'disabled' })
    expect(await current()).toMatchObject({ status: 'waiting_approval', attempts: 0 })
  } finally {
    old.release()
  }
})
