import { test, expect, type Locator, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const a = 'SC20260518',
  b = 'SC20260519'
const partial = '请您撤回 ' + b + ' 的退款申请，然后保留取消订单申请'
const complete = '麻烦您帮我撤回 ' + b + ' 的退款申请，保留 ' + a + ' 的取消订单申请'
const human = '请撤回 ' + b + ' 的退款申请'
const button = (el: Page | Locator, name: string) => el.getByRole('button', { name, exact: true })
const fits = async (el: Locator) =>
  expect(await el.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)

for (const mode of ['withdrawal', 'clarify', 'changed', 'lost'])
  test('核对撤回原话后刷新，按原任务和筛选返回审批 · ' + mode, async ({ page }, info) => {
    test.slow()
    const { prefix } = await newWorkspace(page)
    const api = prefix + '/api'
    const studio = prefix + '/studio#'
    const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
    const guest = await page.context().newPage()
    const desk = await page.context().newPage()
    for (const p of [page, guest, desk]) await p.setViewportSize({ width: 320, height: 780 })
    await guest.goto(prefix + '/chat')
    await button(guest, '以访客身份咨询').click()
    const replies = guest.locator('.portal-turn.assistant')
    async function send(text: string, manual = false) {
      const n = await replies.count()
      await guest.getByLabel('输入消息').fill(text)
      await button(guest, '发送').click()
      await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
      await expect(guest.getByLabel('输入消息')).toHaveValue('')
      await expect(replies).toHaveCount(manual ? n : n + 1)
      return replies.last()
    }
    for (const text of ['请退款 ' + a, '请退款 ' + b, '请取消订单 ' + a]) await send(text)
    await button(guest, '转人工').click()
    await expect(button(guest, '已转人工')).toBeVisible()
    for (const text of ['请撤回 ' + a + ' 的退款申请', human, '请撤回 ' + a + ' 的取消订单申请'])
      await send(text, true)
    const before = await state()
    const live = before.sessions[0]
    const job = before.tasks.find((t) => t.input.orderId === b)!
    expect(before.tasks.filter((t) => t.withdrawalChoice?.human)).toHaveLength(3)
    const route = studio + 'sessions/' + live.id
    const target = studio + 'executions/' + job.id
    await desk.goto(route)
    await button(desk, '恢复 AI').click()
    await expect(button(guest, '转人工')).toBeVisible()
    const taskURL = target + '?tab=approval'
    await page.goto(taskURL)
    await send(partial)
    const source = (await state()).sessions
      .find((s) => s.id === live.id)!
      .messages.find((m) => m.text === partial)!
    const detail = page.locator('.op-detail')
    const note = detail.locator('.withdrawal-note')
    const panel = page.locator('.ad-preview')
    const control = mode === 'clarify' ? button(panel, '回到会话') : button(note, '查看撤回原话')
    await expect(note).toContainText(partial)
    await control.press('Enter')
    const turn = page.locator('.turn[data-match=true]')
    const back = button(page, '返回审批')
    await expect(page).toHaveURL(route + '?message=' + source.id)
    await expect(turn).toBeFocused()
    await expect(turn).toHaveAccessibleDescription(partial)
    await expect(back).toBeVisible()
    if (mode === 'lost') {
      // Model a changed account and a missing task independently. The
      // history entry is an interface hint, never a grant of access.
      const copy = await page.context().newPage()
      await copy.goto(page.url())
      await expect(copy.locator('.turn[data-match=true]')).toContainText(partial)
      await expect(button(copy, '返回审批')).toHaveCount(0)
      await copy.close()
      await page.evaluate(() => {
        const value = history.state
        value.serviceCat.owner += '/other'
        history.replaceState(value, '')
      })
      await page.reload()
      await expect(turn).toContainText(partial)
      await expect(back).toHaveCount(0)
      await page.goto(taskURL)
      await control.press('Enter')
      await expect(back).toBeVisible()
      await page.addInitScript((id) => {
        const Source = window.EventSource
        window.EventSource = class extends Source {
          constructor(url: string | URL, options?: EventSourceInit) {
            super(url, options)
            this.addEventListener('snapshot', (event) => {
              const data = JSON.parse(event.data) as State
              data.tasks = data.tasks.filter((t) => t.id !== id)
              Object.defineProperty(event, 'data', { value: JSON.stringify(data) })
            })
          }
        }
      }, job.id)
      await page.route('**/api/state', async (route) => {
        const response = await route.fetch()
        const data = (await response.json()) as State
        data.tasks = data.tasks.filter((t) => t.id !== job.id)
        await route.fulfill({ response, json: data })
      })
      await page.reload()
      await expect(turn).toContainText(partial)
      await expect(back).toHaveCount(0)
      await expect(turn).not.toBeFocused()
      return
    }
    if (mode === 'changed') {
      await back.focus()
      await send(complete)
      await expect(desk.locator('.session-attention .approve')).toHaveCount(2)
      await expect(back).toBeFocused()
    }
    await page.reload()
    await expect(turn).toBeFocused()
    await expect(turn).toHaveAccessibleDescription(partial)
    await fits(page.locator('body'))
    await page.screenshot({ path: info.outputPath('source.png'), animations: 'disabled' })
    await back.press('Enter')
    await expect(page).toHaveURL(taskURL)
    await expect(detail.locator('.op-id')).toContainText(job.id.slice(0, 6))
    if (mode === 'changed') {
      await expect(detail.locator('.op-outside')).toContainText('当前任务不在筛选结果中')
      await expect(note).toBeFocused()
      const latest = (await state()).sessions
        .find((s) => s.id === live.id)!
        .messages.find((m) => m.text === complete)!
      await expect(control).toHaveAttribute('data-withdrawal-message', latest.id)
    } else {
      await expect(control).toBeFocused()
      await expect(button(panel, '批准执行')).toBeDisabled()
    }
    await fits(detail)
    await page.screenshot({ path: info.outputPath('returned.png'), animations: 'disabled' })
    expect((await state()).tasks.filter((t) => t.sessionId === live.id).every((t) => !t.attempts)).toBe(true)
  })
