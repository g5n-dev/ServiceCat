import { test, expect, type Locator, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

const button = (el: Page | Locator, name: string) => el.getByRole('button', { name, exact: true })
const ids = ['SC20260518', 'SC20260519']
const titles = ['北京门店取消订单手续费', '上海门店退款手续费']
const fees = [titles[0] + '每笔六元。', titles[1] + '每笔四元。']
const asks = ['北京门店取消订单 ' + ids[0] + ' 手续费多少？', '上海门店退款 ' + ids[1] + ' 手续费多少？']
const apply = ['我接受刚才的报价，请取消订单 ' + ids[0], '费用已确认，请退款 ' + ids[1]]
const text = apply.join('；')
const fits = async (el: Locator) =>
  expect(await el.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
async function fixture(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  for (const [i, title] of titles.entries()) {
    const r = await page.request.put(api + '/knowledge/tenant/documents/quote-' + i, {
      data: { title, content: fees[i], keywords: [i ? '退款' : '取消订单', '手续费'], publish: true },
    })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  const guest = await page.context().newPage()
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  const replies = guest.locator('.portal-turn.assistant')
  async function send(input: string) {
    const count = await replies.count()
    await guest.getByLabel('输入消息').fill(input)
    await button(guest, '发送').click()
    await expect(replies).toHaveCount(count + 1)
    return replies.last()
  }
  for (const [i, ask] of asks.entries()) await expect(await send(ask)).toContainText(fees[i])
  await expect(await send(text)).toContainText('需人工审批')
  const read = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const state = await read()
  const [s] = state.sessions
  const jobs = ids.map((id) =>
    state.tasks.find((t) => t.input.orderId === id && t.status === 'waiting_approval')!,
  )
  expect(jobs.map((t) => t.capabilityId)).toEqual(['order.cancel', 'order.refund'])
  const studio = prefix + '/studio#'
  const session = studio + 'sessions/' + s.id
  const turn = (input: string) =>
    session + '?message=' + s.messages.find((m) => m.role === 'user' && m.text === input)!.id
  const detail = (n: number) => studio + 'executions/' + jobs[n].id
  await page.setViewportSize({ width: 320, height: 780 })
  const panel = page.locator('.ad-preview')
  const active = page.locator('.turn[data-match=true]')
  const pending = (n: number) =>
    page.locator('.session-attention .approve').filter({ hasText: ids[n] }).getByRole('button')
  const quote = (n: number) => active.locator('.fee-quote').filter({ hasText: ids[n] })
  return { panel, active, pending, quote, detail, turn, session, send, read, jobs }
}

test('从会话待办核对取消订单报价，另一窗口撤回后仍能回到原申请', async ({ page }, info) => {
  const { pending, turn, session, detail, panel, send, quote, read, jobs } = await fixture(page)
  await page.goto(session)
  await pending(0).press('Enter')
  await expect(page).toHaveURL(detail(0))
  await expect(panel).toContainText(apply[0])
  await expect(panel).not.toContainText(fees[1])
  await button(panel, '查看询价原话').press('Enter')
  await expect(page).toHaveURL(turn(asks[0]))
  await button(page, '返回审批').press('Enter')
  await expect(button(panel, '查看询价原话')).toBeFocused()
  await page.screenshot({ path: info.outputPath('approval.png'), animations: 'disabled' })
  await button(page, '返回申请轮次').press('Enter')
  await expect(page).toHaveURL(turn(text))
  await expect(pending(0)).toBeFocused()
  await expect(pending(0)).toHaveAccessibleName('查看任务 · ' + ids[0])
  await expect(pending(1)).toHaveAccessibleName('查看任务 · ' + ids[1])
  await pending(0).press('Enter')
  await button(panel, '批准执行').click()
  const confirm = button(page.getByRole('dialog'), '确认批准执行')
  await expect(confirm).toBeEnabled()
  await expect(await send('我撤回对 SC20260518 这笔手续费的确认')).toContainText(ids[0])
  await expect(confirm).not.toBeEnabled()
  await page.keyboard.press('Escape')
  await button(page, '返回申请轮次').click()
  await expect(page).toHaveURL(turn(text))
  await expect(quote(0)).toContainText('已取消')
  await expect(quote(0).getByRole('button', { name: /查看申请/ })).toBeFocused()
  await expect(pending(0)).toHaveCount(0)
  await expect(pending(1)).toBeVisible()
  await page.screenshot({ path: info.outputPath('withdrawn.png'), animations: 'disabled' })
  await pending(1).click()
  await expect(page).toHaveURL(detail(1))
  await button(panel, '批准执行').click()
  await button(page.getByRole('dialog'), '确认批准执行').click()
  await expect
    .poll(async () => (await read()).tasks.find((t) => t.id === jobs[1].id)?.status)
    .toBe('completed')
  const final = await read()
  expect(jobs.map((j) => final.tasks.find((t) => t.id === j.id)?.attempts)).toEqual([0, 1])
})

test('英文窗口查看同轮另一笔的原话，刷新后只恢复可验证来源与准确焦点', async ({ page }, info) => {
  const { detail, turn, active, panel, session, pending, quote } = await fixture(page)
  await page.goto(session)
  await pending(1).click()
  await expect(page).toHaveURL(detail(1))
  await expect(button(page, '返回申请轮次')).toBeVisible()
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  const direct = await page.context().newPage()
  await direct.goto(detail(1))
  await expect(direct.locator('.ad-preview')).toContainText(fees[1])
  await expect(button(direct, 'Back to request turn')).toHaveCount(0)
  await expect(button(direct, '返回申请轮次')).toHaveCount(0)
  await direct.close()
  await page.reload()
  await expect(panel).toContainText(fees[1])
  const back = button(page, 'Back to request turn')
  await expect(back).toBeVisible()
  const open = button(panel, 'View complete message')
  await open.press('Enter')
  await expect(page).toHaveURL(turn(text))
  await expect(active).toContainText(text)
  await expect(active.locator('.fee-quote[aria-current=true]')).toHaveCount(1)
  await expect(quote(1)).toHaveAttribute('aria-current', 'true')
  await fits(active)
  await page.screenshot({ path: info.outputPath('origin-en.png'), animations: 'disabled' })
  await button(page, 'Back to approval').press('Enter')
  await expect(page).toHaveURL(detail(1))
  await expect(panel).toContainText(fees[1])
  await expect(open).toBeFocused()
  await expect(open).toBeInViewport()
  await page.screenshot({ path: info.outputPath('returned-en.png'), animations: 'disabled' })
  const chat = button(panel, 'Open chat')
  await chat.press('Enter')
  await button(page, 'Back to approval').press('Enter')
  await expect(chat).toBeFocused()
  await back.press('Enter')
  await expect(page).toHaveURL(turn(text))
  await expect(pending(1)).toBeFocused()
  await expect(quote(1)).toHaveAttribute('aria-current', 'true')
})

test('已打开的报价错链时保留原单取消，业务任务改绑后不能操作替代单', async ({ page }, info) => {
  // Corrupt this browser's subscription only. Never send a decision based
  // on the deliberately altered history to the working tenant.
  await page.addInitScript(([a, b]) => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener(
          'snapshot',
          (event) => {
            const state = JSON.parse(event.data) as State
            const session = state.sessions.find((s) => s.intents.filter((i) => i.feeQuote).length === 2)
            if (!session) return
            const owner = (id: string) =>
              session.intents.find((i) => i.feeQuote && i.entities.orderId === id)!
            const target = owner(a)
            const job = state.tasks.find((t) => t.intentId === target.id)!
            const publish = () =>
              this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(state) }))
            window.addEventListener(
              'change-quote',
              () => {
                target.feeQuote = owner(b).feeQuote
                publish()
              },
              { once: true },
            )
            window.addEventListener(
              'change-job',
              () => {
                job.intentId = owner(b).id
                job.input.orderId = b
                publish()
              },
              { once: true },
            )
          },
          { once: true },
        )
      }
    }
  }, ids)
  const { panel, turn, detail, quote } = await fixture(page)
  await page.goto(turn(text))
  await quote(0)
    .getByRole('button', { name: /查看申请/ })
    .click()
  await expect(page).toHaveURL(detail(0))
  await expect(button(panel, '批准执行')).toBeEnabled()
  await page.evaluate(() => window.dispatchEvent(new Event('change-quote')))
  await expect(page.locator('.op-detail')).not.toContainText(fees[0])
  await page.screenshot({ path: info.outputPath('unverified.png'), animations: 'disabled' })
  await expect(panel).toContainText('无法核对原报价')
  await expect(panel).toContainText(apply[0])
  await expect(panel).not.toContainText(fees[1])
  await expect(button(panel, '批准执行')).toBeDisabled()
  await expect(button(panel, '取消任务')).toBeEnabled()
  await expect(page.locator('.op-detail')).not.toContainText('第 0 轮')
  await page.evaluate(() => window.dispatchEvent(new Event('change-job')))
  await expect(page.locator('.op-recover')).toContainText('报价关联已变化')
  await expect(panel).toHaveCount(0)
  await expect(button(page, '取消任务')).toHaveCount(0)
  await button(page, '返回申请轮次').click()
  await expect(page).toHaveURL(turn(text))
  await expect(quote(0)).toHaveCount(0)
})
