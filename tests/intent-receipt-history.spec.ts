import { writeFile } from 'node:fs/promises'
import { test, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const request = '申请退款 SC20260518'
const query = '退款 SC20260518 处理了吗？'
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
async function fixture(page: Page) {
  const { prefix } = await newWorkspace(page)
  const studio = prefix + '/studio#'
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const post = async (path: string, data = {}) => {
    const res = await page.request.post(api + path, { data })
    expect(res.ok(), path).toBeTruthy()
    return res.json()
  }
  const { id } = await post('/sessions', { channel: 'chat', agentId: 'mia' })
  const send = async (text: string) => {
    await post('/sessions/' + id + '/messages', { text })
    return (await state()).sessions[0].intents.at(-1)!
  }
  const first = await send(request)
  const one = await send(query)
  const original = (await state()).tasks[0]
  expect(one.inquiryIntentId).toBe(first.id)
  expect(original.intentId).toBe(first.id)
  const second = async () => {
    await send('不要退款 SC20260518')
    const next = await send(request)
    const two = await send(query)
    const task = (await state()).tasks[0]
    expect(task.id).not.toBe(original.id)
    expect(two.inquiryIntentId).toBe(next.id)
    expect(task.intentId).toBe(next.id)
    return { task, two }
  }
  return { studio, state, id, one, original, second, post, send }
}

test('实时会话离开后同单同文再次提交，浏览器后退仍回到首次查询', async ({ page }, info) => {
  const { studio, id, original, one, second, state } = await fixture(page)
  await page.goto(studio + 'sessions/' + id)
  const open = button(page, '查看引用的订单操作')
  await open.press('Enter')
  await expect(page).toHaveURL(studio + 'executions/' + original.id)
  const { task } = await second()
  await expect(page.locator('.op-detail')).toContainText('已取消')
  await page.goBack()
  await expect(open).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: info.outputPath('session-return.png') })
  await open.press('Enter')
  await expect(page).toHaveURL(studio + 'executions/' + original.id)
  await button(page, '返回查询轮次').click()
  await expect(page).toHaveURL(studio + 'sessions/' + id + '?message=' + one.messageId)
  await expect(open).toBeFocused()
  await expect(page.locator('.intent')).toContainText('第 2 轮意图')
  await expect(page.locator('.session-attention')).toHaveCount(0)
  await button(page, '查看完整会话').click()
  await button(page.locator('.session-attention'), '查看任务').click()
  await expect(page).toHaveURL(studio + 'executions/' + task.id)
  await expect(button(page, '返回查询轮次')).toHaveCount(0)
  expect((await state()).tasks).toMatchObject([
    { id: task.id, status: 'waiting_approval' },
    { id: original.id, status: 'cancelled' },
  ])
})

// Capture real click dispatch to the next frame after the destination is
// focused, at least 90% opaque and in the viewport. This does not include Playwright round trips.
async function measure(control: Locator, selector: string) {
  await control.evaluate((el, selector) => {
    el.addEventListener(
      'click',
      () => {
        performance.mark('receipt-start')
        const frame = () => {
          const target = document.querySelector(selector)
          const box = target?.getBoundingClientRect()
          let opacity = 1
          for (let node = target; node; node = node.parentElement)
            opacity *= Number(getComputedStyle(node).opacity)
          if (
            target === document.activeElement &&
            box &&
            box.height &&
            box.top >= 0 &&
            box.bottom <= innerHeight &&
            opacity >= 0.9
          ) {
            requestAnimationFrame(() => performance.measure('receipt-ready', 'receipt-start'))
          } else requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      },
      { once: true },
    )
  }, selector)
  await control.click()
}

test('质检可查看同文第二次操作的最新状态，返回时保留原查询和焦点', async ({ page }, info) => {
  const { studio, post, state, second } = await fixture(page)
  const { task, two } = await second()
  await post('/tasks/' + task.id + '/approve')
  await expect.poll(async () => (await state()).tasks[0].status).toBe('completed')
  const before = await state()
  await page.goto(studio + 'executions')
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await page.setViewportSize({ width: 320, height: 740 })
  const quality = studio + 'quality/' + two.messageId + '?tab=metrics'
  const operation = studio + 'executions/' + task.id
  await page.goto(quality)
  const linked = button(page, 'View linked order action')
  const back = button(page, 'Return to inquiry')
  const answer = page.locator('.td-messages')
  await expect(answer).toContainText('需人工审批')
  const detail = page.locator('.op-detail')
  for (let i = 0; i < 3; i++) {
    await measure(linked, '.inquiry-return button')
    await expect(page).toHaveURL(operation)
    await expect(detail).toContainText('Completed')
    await expect(detail).toContainText('The inquiry in turn 5 refers to the action in turn 4')
    await expect(back).toBeFocused()
    await expect(back).toBeInViewport()
    expect(await detail.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await expect
      .poll(() => page.evaluate(() => performance.getEntriesByName('receipt-ready').length))
      .toBe(i * 2 + 1)
    if (i === 0) await page.screenshot({ animations: 'disabled', path: info.outputPath('en-task.png') })
    await measure(back, '.tm-node [data-inquiry] button')
    await expect(page).toHaveURL(quality)
    await expect(linked).toBeFocused()
    await expect(linked).toBeInViewport()
    await expect(answer).toContainText('需人工审批')
    await expect
      .poll(() => page.evaluate(() => performance.getEntriesByName('receipt-ready').length))
      .toBe(i * 2 + 2)
  }
  const timings = await page.evaluate(() =>
    performance.getEntriesByName('receipt-ready').map((e) => e.duration),
  )
  await writeFile(
    info.outputPath('click-to-next-frame-ms.json'),
    JSON.stringify({
      open: timings.filter((_, i) => i % 2 === 0),
      back: timings.filter((_, i) => i % 2 === 1),
    }),
  )
  await page.screenshot({ animations: 'disabled', path: info.outputPath('en-turn.png') })
  await page.goto(operation)
  await expect(detail).toContainText('Completed')
  await expect(back).toHaveCount(0)
  expect((await state()).tasks).toEqual(before.tasks)
})

test('手机坐席核对混合查询后，仍选中第二条引用而非首条物流', async ({ page }, info) => {
  const { studio, id, original, send, state } = await fixture(page)
  const mixed = await send('查物流 SC20260519；退款 SC20260518 处理了吗？')
  const current = (await state()).sessions[0].intents.filter((i) => i.messageId === mixed.messageId)
  expect(current).toMatchObject([{ type: 'logistics.query' }, { inquiryIntentId: original.intentId }])
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto(studio + 'sessions/' + id)
  await page.locator('.ins-toggle').click()
  const siblings = page.locator('.intent-list [aria-pressed]')
  await siblings.nth(1).click()
  const link = button(page, '查看引用的订单操作')
  await link.click()
  await expect(page).toHaveURL(studio + 'executions/' + original.id)
  await button(page, '返回查询轮次').click()
  await expect(siblings.nth(1)).toHaveAttribute('aria-pressed', 'true')
  await expect(link).toBeFocused()
  await expect(link).toBeInViewport()
  await page.screenshot({ animations: 'disabled', path: info.outputPath('mixed.png') })
})
