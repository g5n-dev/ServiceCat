import { test, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (el: Page | Locator, name: string) => el.getByRole('button', { name, exact: true })
const fits = async (el: Locator) =>
  expect(await el.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
const orders = ['SC20260518', 'SC20260519']
const places = ['北京', '上海']
const amounts = [3, 8]
const title = (i: number) => places[i] + '门店退款手续费'
const price = (i: number, yuan = amounts[i]) => title(i) + '每笔' + yuan + '元。'
const inquiry = (i: number) => places[i] + '门店退款 ' + orders[i] + '，需要手续费吗？'
const apply = (i: number) => '费用已确认，请退款 ' + orders[i]
const request = apply(0) + '；' + apply(1)

async function conversation(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio#'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function publish(i: number, yuan?: number) {
    const r = await page.request.put(api + '/knowledge/tenant/documents/fees-' + i, {
      data: {
        title: title(i),
        keywords: ['退款', '手续费', '退款手续费'],
        content: price(i, yuan),
        publish: true,
      },
    })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  for (const i of [0, 1]) await publish(i)
  const guest = await page.context().newPage()
  await guest.setViewportSize({ width: 320, height: 780 })
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  const replies = guest.locator('.portal-turn.assistant')
  const send = async (text: string) => {
    const count = await replies.count()
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(replies).toHaveCount(count + 1)
    return replies.last()
  }
  for (const i of [0, 1]) await expect(await send(inquiry(i))).toContainText(price(i))
  await send(request)
  const before = await state()
  const session = before.sessions[0]
  const input = session.messages.find((m) => m.role === 'user' && m.text === request)!
  const base = studio + 'sessions/' + session.id + '?message='
  const current = base + input.id
  await page.setViewportSize({ width: 320, height: 780 })
  await page.goto(current)
  const turn = page.locator('.turn[data-match=true]')
  const panel = page.locator('.ad-preview')
  const dialog = page.getByRole('dialog')
  const jobs = orders.map((orderId) =>
    before.tasks.find((t) => t.capabilityId === 'order.refund' && t.input.orderId === orderId)!,
  )
  const quoteUrl = (i: number) =>
    base + session.messages.find((m) => m.role === 'user' && m.text === inquiry(i))!.id
  const detail = (i: number) => studio + 'executions/' + jobs[i].id
  return {
    guest,
    state,
    before,
    session,
    input,
    send,
    studio,
    publish,
    current,
    turn,
    panel,
    dialog,
    jobs,
    quoteUrl,
    detail,
    replies,
  }
}

test('同轮两个明确申请各自引用原报价，拒绝第一笔、执行第二笔不串单', async ({ page }, info) => {
  const { guest, state, turn, panel, dialog, current, jobs, quoteUrl, detail, replies } =
    await conversation(page)
  await expect(turn).toContainText(request)
  await guest.screenshot({ path: info.outputPath('guest-pending.png'), animations: 'disabled' })
  await page.screenshot({ path: info.outputPath('workbench.png'), animations: 'disabled' })
  await expect(turn.locator('.fee-quote')).toHaveCount(2)
  for (const i of [0, 1]) {
    await expect(replies.last()).toContainText(orders[i])
    expect(jobs[i]).toMatchObject({ input: { text: apply(i) }, status: 'waiting_approval' })
    const card = turn.locator('.fee-quote').nth(i)
    await expect(card).toContainText(orders[i])
    await expect(card).toContainText(price(i))
    await expect(card).not.toContainText(price(1 - i))
    await fits(card)
    const view = card.getByRole('button', { name: /查看询价原话/ })
    await view.press('Enter')
    await expect(page).toHaveURL(quoteUrl(i))
    await expect(turn).toContainText(inquiry(i))
    await button(page, '返回申请').click()
    await expect(page).toHaveURL(current)
    await expect(view).toBeFocused()
    await expect(view).toBeInViewport()
  }
  await fits(page.locator('.transcript'))
  for (const i of [0, 1]) {
    const card = turn.locator('.fee-quote').nth(i)
    const view = card.getByRole('button', { name: /查看申请/ })
    await view.click()
    await expect(page).toHaveURL(detail(i))
    await expect(panel).toContainText(apply(i))
    await expect(panel).toContainText(price(i))
    await expect(panel).not.toContainText(orders[1 - i])
    await expect(panel).not.toContainText(price(1 - i))
    await button(panel, i ? '批准执行' : '取消任务').click()
    await expect(dialog).toContainText(apply(i))
    await expect(dialog).not.toContainText(orders[1 - i])
    await fits(dialog)
    const confirm = button(dialog, i ? '确认批准执行' : '确认取消任务')
    await expect(confirm).toBeEnabled()
    if (i) await page.screenshot({ path: info.outputPath('approve-second.png'), animations: 'disabled' })
    await confirm.click()
    await expect
      .poll(async () => (await state()).tasks.find((t) => t.id === jobs[i].id)?.status)
      .toBe(i ? 'completed' : 'cancelled')
    await button(page, '返回申请轮次').click()
    await expect(page).toHaveURL(current)
    await expect(view).toBeFocused()
  }
  const receipts = guest.locator('.portal-turn.system')
  await expect(receipts).toHaveCount(2)
  await expect(receipts.first()).toContainText(orders[0])
  await expect(receipts.first()).toContainText('撤销')
  await expect(receipts.last()).toContainText(orders[1])
  await expect(receipts.last()).toContainText('已退款')
  await guest.screenshot({ path: info.outputPath('receipts.png'), animations: 'disabled' })
  const after = await state()
  expect(orders.map((id) => after.orders?.find((o) => o.id === id)?.status)).toEqual(['未发货', '已退款'])
  expect(jobs.map((j) => after.tasks.find((t) => t.id === j.id)?.attempts)).toEqual([0, 1])
})

test('英文窄屏仅本单改价失效，另一单保留原报价且可批准', async ({ page }, info) => {
  const { turn, panel, dialog, publish } = await conversation(page)
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await expect(turn.locator('.fee-quote')).toHaveCount(2)
  await fits(page.locator('.transcript'))
  for (const card of await turn.locator('.fee-quote').all()) await fits(card)
  await page.screenshot({ path: info.outputPath('workbench-en.png'), animations: 'disabled' })
  const view = (i: number) => button(turn, 'View request · ' + orders[i])
  await view(0).click()
  await button(panel, 'Approve').click()
  await expect(button(dialog, 'Confirm approval')).toBeEnabled()
  await publish(0, 6)
  await expect(dialog).toContainText('no longer valid')
  await expect(dialog).toContainText(price(0))
  await expect(dialog).not.toContainText(price(0, 6))
  await expect(button(dialog, 'Confirm approval')).toBeDisabled()
  await fits(dialog)
  await page.screenshot({ path: info.outputPath('changed-en.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await expect(button(panel, 'Cancel task')).toBeEnabled()
  await button(page, 'Back to request turn').click()
  await expect(view(0)).toBeFocused()
  await view(1).click()
  await expect(panel).toContainText(price(1))
  await expect(panel).not.toContainText(price(0))
  await expect(button(panel, 'Approve')).toBeEnabled()
})

test('客户撤回第二笔手续费的确认，第一笔仍可执行且没有重复派单', async ({ page }, info) => {
  const { turn, send, state, jobs, panel, dialog } = await conversation(page)
  await button(turn, '查看申请 · ' + orders[1]).click()
  await button(panel, '批准执行').click()
  await expect(button(dialog, '确认批准执行')).toBeEnabled()
  const answer = await send('我撤回对 SC20260519 这笔手续费的确认')
  await expect(answer).toContainText(orders[1])
  await expect(answer).not.toContainText(orders[0])
  await expect(button(dialog, '确认批准执行')).not.toBeEnabled()
  await page.keyboard.press('Escape')
  await button(page, '返回申请轮次').click()
  await expect(turn.locator('.fee-quote').first()).toContainText('待审批')
  await expect(turn.locator('.fee-quote').last()).toContainText(/已撤销|已取消/)
  await page.screenshot({ path: info.outputPath('withdrawn.png'), animations: 'disabled' })
  await button(turn, '查看申请 · ' + orders[0]).click()
  await button(panel, '批准执行').click()
  await button(dialog, '确认批准执行').click()
  await expect
    .poll(async () => (await state()).tasks.find((t) => t.id === jobs[0].id)?.status)
    .toBe('completed')
  const after = await state()
  expect(after.tasks.filter((t) => t.capabilityId === 'order.refund')).toHaveLength(2)
  expect(jobs.map((j) => after.tasks.find((t) => t.id === j.id)?.attempts)).toEqual([1, 0])
})

test('第一单错指第二单的真实报价时隐藏错误入口，不影响另一单核对', async ({ page }) => {
  // Replay a damaged copy only in the workbench. Both articles and both
  // replies are real and current, so revision equality alone cannot bind them.
  await page.addInitScript(([first, second]) => {
    const SSE = window.EventSource
    window.EventSource = class extends SSE {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener(
          'snapshot',
          (event) => {
            const state = JSON.parse(event.data) as State
            const session = state.sessions.find((s) => s.intents.filter((i) => i.feeQuote).length === 2)
            if (!session) return
            const owner = (id: string) =>
              session.intents.find((i) => i.entities.orderId === id && i.feeQuote)!
            owner(first).feeQuote = owner(second).feeQuote
            window.addEventListener(
              'drop-quote',
              () => {
                delete owner(first).feeQuote
                this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(state) }))
              },
              { once: true },
            )
            window.addEventListener(
              'swap-quote',
              () => this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(state) })),
              { once: true },
            )
          },
          { once: true },
        )
      }
    }
  }, orders)
  const { turn, panel, jobs } = await conversation(page)
  await expect(turn.locator('.fee-quote')).toHaveCount(2)
  await page.evaluate(() => window.dispatchEvent(new Event('swap-quote')))
  const card = turn.locator('.fee-quote')
  await expect(card).toHaveCount(1)
  await expect(card).toContainText(orders[1])
  await expect(card).toContainText(price(1))
  await expect(button(turn, '查看申请 · ' + orders[0])).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('drop-quote')))
  await expect(card).toHaveCount(1)
  await expect(card).toContainText(orders[1])
  await button(turn, '查看申请 · ' + orders[1]).click()
  await expect(panel).toContainText(apply(1))
  await expect(button(panel, '批准执行')).toBeEnabled()
  await page.evaluate((id) => {
    location.hash = 'executions/' + id
  }, jobs[0].id)
  await expect(panel).toContainText('原请求关联无效')
  await expect(button(panel, '批准执行')).toBeDisabled()
  await expect(button(panel, '取消任务')).toBeEnabled()
})
