import { randomUUID } from 'node:crypto'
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
  return { panel, active, pending, quote, detail, turn, session, send, read, jobs, api }
}

for (const mode of ['pending', 'question', 'withdrawn', 'nested', 'operator'])
  test('同轮两笔申请仅回到选中来源 · ' + mode, async ({ page }, info) => {
    test.slow()
    const { panel, active, pending, quote, detail, turn, session, send, read, jobs, api } =
      await fixture(page)
    const index = mode === 'withdrawn' ? 0 : 1
    const request = turn(text).replace('?message=', '?tab=active&message=')
    const question = mode === 'question'
    const nested = mode === 'nested'
    const control = question
      ? quote(index).locator('[data-quote-action=question]')
      : nested
        ? quote(index).locator('[data-quote-action=task]')
        : pending(index)
    const destination = question ? turn(asks[index]) : detail(index)
    const backName = question ? '返回申请' : '返回申请轮次'
    const back = button(page, backName)
    await page.goto(nested || question ? request : session + '?tab=active')
    await control.press('Enter')
    await expect(page).toHaveURL(destination)
    await expect(back).toBeVisible()
    const checkReference = async () => {
      const state = await page.evaluate(() => JSON.stringify([history.state, location.href]))
      for (const raw of [...fees, ...ids, ...asks, ...apply]) expect(state).not.toContain(raw)
    }
    await checkReference()
    if (mode === 'operator') {
      // Switch the actual tenant cookie to an operator. This account can
      // still inspect the task but did not follow the admin's quote link.
      const login = { name: 'reviewer', password: randomUUID() }
      expect(
        (await page.request.post(api + '/auth/users', { data: { ...login, role: 'operator' } })).ok(),
      ).toBeTruthy()
      expect((await page.request.post(api + '/auth/login', { data: login })).ok()).toBeTruthy()
      await page.reload()
      await expect(page.locator('.op-detail')).toContainText(ids[index])
      await expect(back).toHaveCount(0)
      await expect(button(panel, '批准执行')).toHaveCount(0)
      return
    }
    const copy = await page.context().newPage()
    await copy.goto(page.url())
    await expect(copy.locator(question ? '.turn[data-match=true]' : '.ad-preview')).toContainText(
      question ? asks[index] : fees[index],
    )
    await expect(button(copy, backName)).toHaveCount(0)
    await copy.close()
    if (mode === 'withdrawn') {
      await back.focus()
      await expect(await send('我撤回对 SC20260518 这笔手续费的确认')).toContainText(ids[index])
      await expect(page.locator('.op-detail')).toContainText('已取消')
      await expect(back).toBeFocused()
    }
    if (nested) {
      const source = page.locator('.op-facts [data-session-message]')
      await source.press('Enter')
      await expect(page).toHaveURL(turn(text))
      await page.reload()
      await expect(active).toBeFocused()
      await expect(quote(index)).toHaveAttribute('aria-current', 'true')
      await button(page, '返回审批').press('Enter')
      await expect(source).toBeFocused()
      await expect(page).toHaveURL(detail(index))
    } else await page.reload()
    await expect(back).toBeVisible()
    if (question) {
      await expect(active).toBeFocused()
      await expect(active).toHaveAccessibleDescription(asks[index])
    } else {
      await expect(panel).toContainText(fees[index])
      await expect(panel).not.toContainText(fees[1 - index])
    }
    await fits(page.locator('body'))
    await page.screenshot({ path: info.outputPath('refreshed.png'), animations: 'disabled' })
    await back.press('Enter')
    await expect(page).toHaveURL(request)
    await expect(active).toContainText(text)
    const focused = mode === 'withdrawn' ? quote(index).locator('[data-quote-action=task]') : control
    await expect(focused).toBeFocused()
    await expect(focused).toBeInViewport()
    await expect(active.locator('.fee-quote[aria-current=true]')).toHaveCount(1)
    await expect(quote(index)).toHaveAttribute('aria-current', 'true')
    await checkReference()
    await fits(active)
    await page.screenshot({ path: info.outputPath('returned.png'), animations: 'disabled' })
    const result = await read()
    for (const [i, job] of jobs.entries())
      expect(result.tasks.find((t) => t.id === job.id)).toMatchObject({
        attempts: 0,
        status: mode === 'withdrawn' && i === 0 ? 'cancelled' : 'waiting_approval',
      })
  })

test('重载期间同一个任务 ID 改绑至另一笔申请，不展示替代操作', async ({ page }) => {
  test.slow()
  const { quote, turn, jobs, detail, panel, read } = await fixture(page)
  await page.goto(turn(text))
  await quote(1).locator('[data-quote-action=task]').click()
  await expect(page).toHaveURL(detail(1))
  await expect(panel).toContainText(fees[1])
  const id = jobs[1].id
  // Change the projection in this browser only. The server retains the
  // real requests. No mutation is sent back from the altered view.
  const replacement = { ...jobs[0], id }
  await page.addInitScript((target) => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener('snapshot', (e) => {
          const data = JSON.parse(e.data) as State
          data.tasks = data.tasks.map((t) => (t.id === target.id ? target : t))
          Object.defineProperty(e, 'data', { value: JSON.stringify(data) })
        })
      }
    }
  }, replacement)
  await page.route('**/api/state', async (route) => {
    const response = await route.fetch()
    const data = (await response.json()) as State
    data.tasks = data.tasks.map((t) => (t.id === id ? replacement : t))
    await route.fulfill({ response, json: data })
  })
  await page.reload()
  await expect(page.locator('.op-recover')).toContainText('报价关联已变化')
  await expect(panel).toHaveCount(0)
  await expect(button(page, '取消任务')).toHaveCount(0)
  await button(page, '返回申请轮次').press('Enter')
  await expect(page).toHaveURL(turn(text))
  await expect(quote(1)).toHaveCount(0)
  const current = await read()
  for (const job of jobs)
    expect(current.tasks.find((t) => t.id === job.id)).toMatchObject({
      attempts: 0,
      status: 'waiting_approval',
    })
})
