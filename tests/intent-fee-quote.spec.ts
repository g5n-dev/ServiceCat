import { test, expect, type Page, type Locator } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

const button = (el: Page | Locator, name: string) => el.getByRole('button', { name, exact: true })
const fits = async (el: Locator) =>
  expect(await el.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
const inquiry = '退款 SC20260519，需要手续费吗？'
const accept = '费用已确认，请退款 SC20260519'
const previous = '退款手续费按每笔三元计收。'
const changed = '退款手续费按每笔八元计收。'
async function setup(page: Page, decline = false) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio#'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const publish = async (content: string) => {
    const r = await page.request.put(api + '/knowledge/tenant/documents/fee-refund', {
      data: { title: '退款手续费', keywords: ['退款', '手续费', '退款手续费'], content, publish: true },
    })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  await publish(previous)
  const guest = await page.context().newPage()
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  const replies = guest.locator('.portal-turn.assistant')
  async function send(text: string) {
    const count = await replies.count()
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(replies).toHaveCount(count + 1)
    return replies.last()
  }
  await expect(await send(inquiry)).toContainText(previous)
  if (decline) await send('退款 SC20260519，我不同意扣手续费')
  await expect(await send(accept)).toContainText('需人工审批')
  const start = await state()
  const [s] = start.sessions
  const quote = start.tasks.find((t) => t.capabilityId === 'knowledge.query')!
  const revision = (quote.result as { documentRevision: string }).documentRevision
  const write = start.tasks.find((t) => t.capabilityId === 'order.refund')!
  expect(write).toMatchObject({ status: 'waiting_approval', input: { text: accept } })
  const original = s.messages.find((m) => m.text === inquiry)!
  const applied = s.messages.find((m) => m.text === accept)!
  const url = studio + 'executions/' + write.id
  const chat = studio + 'sessions/' + s.id + '?message='
  const dialog = page.getByRole('dialog')
  const panel = page.locator('.ad-preview')
  await page.setViewportSize({ width: 320, height: 780 })
  await page.goto(url)
  return {
    send,
    studio,
    panel,
    dialog,
    guest,
    quote,
    revision,
    write,
    publish,
    state,
    url,
    original: chat + original.id,
    applied: chat + applied.id,
  }
}

test('顾客确认和原报价分开展示，审批与工作台都能返回同一轮', async ({ page }, info) => {
  const { panel, dialog, original, applied, url, revision } = await setup(page, true)
  await button(panel, '批准执行').click()
  await expect(dialog).toContainText(accept)
  await expect(button(dialog, '确认批准执行')).toBeEnabled()
  await page.screenshot({ path: info.outputPath('approval.png'), animations: 'disabled' })
  await expect(dialog).toContainText(previous)
  await expect(dialog).toContainText('报价不代表客户授权')
  await expect(dialog).toContainText(revision.slice(0, 8))
  await fits(dialog)
  await button(dialog, '返回').click()
  const source = button(panel, '查看询价原话')
  await source.press('Enter')
  await expect(page).toHaveURL(original)
  await expect(page.locator('.turn[data-match=true]')).toContainText(inquiry)
  await button(page, '返回审批').click()
  await expect(page).toHaveURL(url)
  await expect(source).toBeFocused()
  await page.goto(applied)
  const bubble = page.locator('.turn[data-match=true]')
  await expect(bubble).toContainText(previous)
  await page.screenshot({ path: info.outputPath('chat.png'), animations: 'disabled' })
  await button(bubble, '查看询价原话').click()
  await expect(page).toHaveURL(original)
  await button(page, '返回申请').click()
  await expect(page).toHaveURL(applied)
  await expect(button(bubble, '查看询价原话')).toBeFocused()
})

test('审批确认中条款改价，保留历史报价并阻止旧审批，仍可取消', async ({ page }, info) => {
  const { panel, dialog, state, guest, publish, send, studio, write } = await setup(page)
  await button(panel, '批准执行').click()
  const submit = button(dialog, '确认批准执行')
  await expect(submit).toBeEnabled()
  await publish(changed)
  await expect(submit).toBeDisabled()
  await expect(dialog).toContainText('重新询价')
  await page.screenshot({ path: info.outputPath('update.png'), animations: 'disabled' })
  await expect(dialog).toContainText(previous)
  await expect(dialog).not.toContainText(changed)
  await fits(dialog)
  await button(dialog, '返回').click()
  await expect(button(panel, '批准执行')).toBeDisabled()
  await button(panel, '取消任务').click()
  await button(dialog, '确认取消任务').click()
  await expect
    .poll(async () => (await state()).tasks.find((t) => t.capabilityId === 'order.refund')?.status)
    .toBe('cancelled')
  expect((await state()).tasks.find((t) => t.capabilityId === 'order.refund')?.attempts).toBe(0)
  await expect(guest.locator('.portal-stream')).not.toContainText(changed)
  await expect(await send(inquiry)).toContainText(changed)
  await expect(await send(accept)).toContainText('需人工审批')
  const next = (await state()).tasks.find(
    (t) => t.capabilityId === 'order.refund' && t.status === 'waiting_approval',
  )!
  expect(next.id).not.toBe(write.id)
  await page.goto(studio + 'executions/' + next.id)
  await expect(panel).toContainText(changed)
  await expect(panel).not.toContainText(previous)
  await button(panel, '批准执行').click()
  await button(dialog, '确认批准执行').click()
  await expect.poll(async () => (await state()).tasks.find((t) => t.id === next.id)?.status).toBe('completed')
  expect((await state()).tasks.find((t) => t.id === write.id)?.attempts).toBe(0)
})

test('费用来源被错指时，已打开的审批不显示不可靠文字，禁止批准但保留取消', async ({ page }) => {
  await page.addInitScript(() => {
    const SSE = window.EventSource
    window.EventSource = class extends SSE {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener(
          'snapshot',
          (e) => {
            const state = JSON.parse(e.data) as State
            const s = state.sessions.find((x) => x.intents.some((i) => i.feeQuote))
            if (!s) return
            const ref = s.intents.find((i) => i.feeQuote)!.feeQuote!
            ref.replyId = s.messages.at(-1)!.id
            window.addEventListener(
              'broken-quote',
              () => this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(state) })),
              { once: true },
            )
          },
          { once: true },
        )
      }
    }
  })
  const { panel, dialog } = await setup(page)
  await button(panel, '批准执行').click()
  await expect(button(dialog, '确认批准执行')).toBeEnabled()
  await page.evaluate(() => window.dispatchEvent(new Event('broken-quote')))
  await expect(button(dialog, '确认批准执行')).toBeDisabled()
  await expect(dialog).toContainText('无法核对原报价')
  await expect(dialog).not.toContainText(previous)
  await button(dialog, '返回').click()
  await expect(button(panel, '查看询价原话')).toHaveCount(0)
  await expect(button(panel, '取消任务')).toBeEnabled()
})

test('管理员在另一窗口撤回知识权限时，旧批准失效且可取消', async ({ page }) => {
  const { panel, studio, dialog } = await setup(page)
  await button(panel, '批准执行').click()
  await expect(button(dialog, '确认批准执行')).toBeEnabled()
  const admin = await page.context().newPage()
  await admin.goto(studio + 'agents')
  await button(admin, '配置').click()
  await admin.getByRole('button', { name: /能力授权/ }).click()
  await admin.getByRole('checkbox', { name: /知识咨询/ }).setChecked(false)
  await button(admin, '保存智能体').click()
  await expect(button(dialog, '确认批准执行')).toBeDisabled()
  await expect(dialog).toContainText('知识查询授权已变更')
  await button(dialog, '返回').click()
  await expect(button(panel, '取消任务')).toBeEnabled()
})

test('英文窄屏打开确认时重新核价，读取异常可重试，到期后不再接受旧报价', async ({ page }, info) => {
  const { dialog, panel } = await setup(page)
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await expect(button(panel, 'Approve')).toBeEnabled()
  let attempts = 0
  await page.route('**/fee-quote', async (route) => {
    if (!attempts++) return route.fulfill({ status: 503, json: { error: 'temporary' } })
    const response = await route.fetch()
    const check = await response.json()
    // Shorten only the server-provided review interval in this browser.
    await route.fulfill({
      response,
      json: { ...check, valid: attempts === 2, expiresAt: check.checkedAt + 1800 },
    })
  })
  await button(panel, 'Approve').click()
  const submit = button(dialog, 'Confirm approval')
  await expect(submit).toBeDisabled()
  await expect(dialog).toContainText('Unable to verify')
  await button(dialog, 'Retry check').click()
  await expect(submit).toBeEnabled()
  await expect(dialog).toContainText('no longer valid')
  await expect(submit).toBeDisabled()
  await fits(dialog)
  await page.screenshot({ path: info.outputPath('expired-en.png'), animations: 'disabled' })
})
