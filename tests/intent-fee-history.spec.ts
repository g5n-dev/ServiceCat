import { test, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (el: Page | Locator, name: string) => el.getByRole('button', { name, exact: true })
const fits = async (el: Locator) =>
  expect(await el.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
const answer = '退款手续费按每笔三元计收。'
const order = 'SC20260519'
const apply = '费用已确认，请退款 ' + order

async function fixture(page: Page, quoted = true) {
  const applyText = quoted ? apply : '请退款 ' + order
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const r = await page.request.put(api + '/knowledge/tenant/documents/fee', {
    data: { title: '退款手续费', keywords: ['退款', '手续费'], content: answer, publish: true },
  })
  expect(r.ok(), await r.text()).toBeTruthy()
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
  await expect(await send('请取消订单 SC20260518')).toContainText('需人工审批')
  if (quoted) await expect(await send('退款 ' + order + '，需要手续费吗？')).toContainText(answer)
  await expect(await send(applyText)).toContainText('需人工审批')
  const read = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const start = await read()
  const job = start.tasks.find((t) => t.capabilityId === 'order.refund')!
  const session = start.sessions[0]
  const id = session.messages.find((m) => m.text === applyText)!.id
  const chat = prefix + '/studio#sessions/' + session.id + '?message=' + id
  const task = prefix + '/studio#executions/' + job.id
  await page.setViewportSize({ width: 320, height: 780 })
  return { job, read, chat, task, guest }
}

async function projectHold(page: Page, id: string, field: string) {
  // Local UI fixture: the customer and tasks are real, but only this staff
  // browser receives the projected historical hold. The untouched server
  // can return a valid price, which must not undo that hold.
  const ref = { id, field }
  await page.addInitScript(({ id, field }) => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options)
        this.addEventListener('snapshot', (e) => {
          const data = JSON.parse(e.data) as State
          const t = data.tasks.find((t) => t.id === id)
          if (t?.status !== 'waiting_approval') return
          Object.assign(t, { [field]: true })
          Object.defineProperty(e, 'data', { value: JSON.stringify(data) })
        })
      }
    }
  }, ref)
  await page.route('**/api/state', async (route) => {
    const res = await route.fetch()
    const data = (await res.json()) as State
    const t = data.tasks.find((t) => t.id === ref.id)
    if (t?.status === 'waiting_approval') Object.assign(t, { [field]: true })
    await route.fulfill({ response: res, json: data })
  })
}

test('无报价的历史退款撤回仅提示原申请已撤回', async ({ page }, info) => {
  const { job, chat, task } = await fixture(page, false)
  await projectHold(page, job.id, 'refundApplicationWithdrawn')
  await page.goto(chat)
  const bar = page.locator('.session-attention')
  await expect(bar).toContainText('退款申请已撤回')
  await bar.getByRole('button').click()
  await expect(page).toHaveURL(task)
  const panel = page.locator('.ad-preview')
  await expect(panel).toContainText('顾客已撤回退款申请')
  await expect(panel).not.toContainText(/费用授权|报价/)
  await expect(button(panel, '批准执行')).toBeDisabled()
  await expect(button(panel, '取消任务')).toBeEnabled()
  await panel.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.screenshot({ path: info.outputPath('no-quote.png'), animations: 'disabled' })
})

for (const [reason, field, label, english, detail] of [
  ['withdrawn', 'feeAuthorizationWithdrawn', '费用授权已撤回', 'Fee consent withdrawn', 'withdrew consent'],
  [
    'unverified',
    'feeAuthorizationUnverified',
    '费用授权待核实',
    'Fee consent unverified',
    'consent cannot be verified',
  ],
  [
    'application',
    'refundApplicationWithdrawn',
    '退款申请已撤回',
    'Refund request withdrawn',
    'withdrew the refund request',
  ],
] as const)
  test('旧待办提示贯穿询价、列表、审批、返回与取消 · ' + reason, async ({ page }, info) => {
    const { job, read, chat, task, guest } = await fixture(page)
    await projectHold(page, job.id, field)
    let checks = 0
    page.on('request', (req) => {
      if (req.url().endsWith('/fee-quote')) checks++
    })
    await page.goto(chat)
    const card = page.locator('.turn[data-match=true] .fee-quote')
    const bar = page.locator('.session-attention')
    await expect(card).toContainText(answer)
    await expect(card).toContainText(label)
    await expect(bar).toContainText(label)
    await expect(bar).not.toContainText('需要审批')
    await expect(page.locator('.tool-call').filter({ hasText: '申请退款' })).toContainText(label)
    expect(checks).toBe(0)
    await fits(card)
    await page.screenshot({ path: info.outputPath('conversation.png'), animations: 'disabled' })
    const open = card.getByRole('button', { name: /查看申请/ })
    const verdict = page.waitForResponse((r) => r.url().endsWith('/fee-quote'))
    await open.press('Enter')
    await expect(page).toHaveURL(task)
    expect((await (await verdict).json()).valid).toBe(true)
    const panel = page.locator('.ad-preview')
    const row = page.locator('.op-selectable[aria-pressed=true]')
    await expect(row).toContainText(label)
    await expect(page.locator('.op-selectable').filter({ hasText: 'SC20260518' })).not.toContainText(label)
    await expect(button(panel, '批准执行')).toBeDisabled()
    await expect(button(panel, '取消任务')).toBeEnabled()
    await expect(panel).not.toContainText('原报价已失效')
    await fits(row)
    // The long source ID can overlap the badge even when the entire row fits.
    await fits(row.locator('.op-stack').nth(1))
    await button(page, '返回申请轮次').press('Enter')
    await expect(open).toBeFocused()
    await page.reload()
    await expect(card).toContainText(label)
    await button(page, '外观与语言').click()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await button(page, 'Done').click()
    await expect(card).toContainText(english)
    await expect(bar).toContainText(english)
    await bar.getByRole('button').click()
    await expect(row).toContainText(english)
    await fits(row)
    // The long source ID can overlap the badge even when the entire row fits.
    await fits(row.locator('.op-stack').nth(1))
    await expect(button(panel, 'Approve')).toBeDisabled()
    await expect(button(panel, 'Open chat')).toBeEnabled()
    await button(panel, 'Cancel task').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText(detail)
    await fits(dialog)
    await page.screenshot({ path: info.outputPath('cancel-en.png'), animations: 'disabled' })
    await button(dialog, 'Confirm stop').click()
    await expect.poll(async () => (await read()).tasks.find((t) => t.id === job.id)?.status).toBe('cancelled')
    await expect(row).not.toContainText(english)
    await expect(guest.locator('.portal-stream')).not.toContainText(label)
    expect(
      (await read()).tasks.filter((t) => t.status === 'waiting_approval').map((t) => t.input.orderId),
    ).toEqual(['SC20260518'])
  })
