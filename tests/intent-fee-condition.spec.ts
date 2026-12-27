import { test, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const request = '申请退款 SC20260518'
const objection = '退款 SC20260518，我不同意扣手续费'
const sibling = '申请退款 SC20260519'
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
const fits = async (el: Locator) =>
  expect(await el.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)

async function fixture(page: Page, prior = true) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio#'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const post = async (path: string, data: object = {}) => {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), await r.text()).toBeTruthy()
    return r.json()
  }
  const { id } = await post('/sessions', { agentId: 'mia', channel: 'chat' })
  const send = (text: string) => post('/sessions/' + id + '/messages', { text })
  if (prior) await send(request)
  await send(sibling)
  await send(objection)
  const snapshot = await state()
  const session = snapshot.sessions.find((s) => s.id === id)!
  const question = session.messages.find((m) => m.text === objection)!
  const answer = session.messages.find((m) => m.role === 'assistant' && m.turnId === question.id)!
  expect(answer.text).toContain(prior ? '已有相关申请记录' : '费用条件尚未核实')
  expect(snapshot.tasks).toHaveLength(prior ? 2 : 1)
  const task = snapshot.tasks.find((t) => t.input.orderId === 'SC20260518')!
  const other = snapshot.tasks.find((t) => t.input.orderId === 'SC20260519')!
  if (prior) expect(task.status).toBe('waiting_approval')
  const quality = studio + 'quality/' + question.id + '?tab=metrics'
  const sessions = studio + 'sessions/' + id
  const focused = sessions + '?message=' + question.id
  const operation = studio + 'executions/' + task?.id
  await page.setViewportSize({ width: 320, height: 780 })
  return { question, studio, send, quality, sessions, focused, operation, task, other, post, state }
}

test('质检可从费用条件回到准确的原退款，晚到的取消和重提不会换绑', async ({ page }, info) => {
  const { operation, quality, state, send, task } = await fixture(page)
  await page.goto(quality)
  const QA = page.locator('.td-messages')
  await expect(QA).toContainText('已有相关申请记录')
  await page.screenshot({ path: info.outputPath('quality.png'), animations: 'disabled' })
  const link = button(QA, '查看原申请')
  await expect(link).toBeVisible()
  await fits(QA)
  await link.press('Enter')
  await expect(page).toHaveURL(operation)
  const detail = page.locator('.op-detail')
  await expect(detail).toContainText('第 3 轮费用澄清关联第 1 轮申请')
  await page.screenshot({ path: info.outputPath('source.png'), animations: 'disabled' })
  await send('不要退款 SC20260518')
  await send('费用已确认，请退款 SC20260518')
  await expect(detail).toContainText('已取消')
  await button(detail, '返回费用澄清').click()
  await expect(page).toHaveURL(quality)
  await expect(link).toBeFocused()
  await expect(QA).toContainText('已有相关申请记录')
  await link.click()
  await expect(page).toHaveURL(operation)
  await expect(detail).toContainText('已取消')
  const snapshot = await state()
  expect(snapshot.tasks.find((t) => t.id === task.id)?.status).toBe('cancelled')
  expect(snapshot.tasks.filter((t) => t.status === 'waiting_approval')).toHaveLength(2)
})

test('工作台定位费用澄清，原申请可查，旁单任务不误挂，英文窄屏可返回', async ({ page }, info) => {
  const { focused, operation, studio } = await fixture(page)
  await page.goto(studio + 'executions')
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await page.goto(focused)
  const transcript = page.locator('.transcript')
  await expect(transcript).toContainText('已有相关申请记录')
  await page.screenshot({ path: info.outputPath('session-en.png'), animations: 'disabled' })
  const link = button(transcript, 'View original request')
  await expect(link).toBeVisible()
  await expect(page.locator('.session-attention')).toHaveCount(0)
  await fits(transcript)
  await link.click()
  await expect(page).toHaveURL(operation)
  const detail = page.locator('.op-detail')
  await fits(detail)
  await button(detail, 'Back to fee clarification').click()
  await expect(page).toHaveURL(focused)
  await expect(link).toBeFocused()
})

test('只有另一单的审批时，不从相似原话或当前任务推断来源', async ({ page }) => {
  const { quality, state } = await fixture(page, false)
  await page.goto(quality)
  const QA = page.locator('.td-messages')
  await expect(QA).toContainText('费用待核实')
  await expect(QA).toContainText('SC20260518')
  await expect(QA).not.toContainText('SC20260519')
  await expect(button(QA, '查看原申请')).toHaveCount(0)
  expect((await state()).tasks).toMatchObject([
    { status: 'waiting_approval', input: { orderId: 'SC20260519' } },
  ])
})

test('历史修复后费用澄清转指另一单，已打开页面不得显示或操作错单', async ({ page }) => {
  const { quality, operation, other, question, state } = await fixture(page)
  // Inject a repaired snapshot into this browser only. No task is rewritten server-side.
  await page.addInitScript(
    ({ wrong, id }) => {
      const EventSourceBase = window.EventSource
      window.EventSource = class extends EventSourceBase {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init)
          this.addEventListener(
            'snapshot',
            (e) => {
              const snapshot = JSON.parse(e.data) as State
              const input = snapshot.sessions[0].messages.find((m) => m.id === id)!
              input.caseInfo!.feeClarification!.intentId = wrong
              window.addEventListener(
                'repair',
                () => this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(snapshot) })),
                { once: true },
              )
            },
            { once: true },
          )
        }
      }
    },
    { wrong: other.intentId, id: question.id },
  )
  await page.goto(quality)
  await button(page.locator('.td-messages'), '查看原申请').click()
  await expect(page).toHaveURL(operation)
  await expect(button(page, '批准执行')).toBeEnabled()
  await page.evaluate(() => window.dispatchEvent(new Event('repair')))
  const detail = page.locator('.op-detail')
  await expect(detail).toContainText('原申请关联已变化')
  await expect(button(detail, '批准执行')).toHaveCount(0)
  await button(detail, '返回费用澄清').click()
  await expect(page).toHaveURL(quality)
  await expect(page.locator('.td-messages')).toContainText('无法定位原记录')
  await expect(button(page, '查看原申请')).toHaveCount(0)
  expect((await state()).tasks.every((t) => t.status === 'waiting_approval' && t.attempts === 0)).toBe(true)
})

test('明确限价撤回旧审批可核对已取消，费用异议旁单保持待审', async ({ page }, info) => {
  const { send, state, studio, operation, task, other } = await fixture(page)
  const limit = '申请退款 SC20260518，手续费最多一元'
  await send(limit)
  const after = await state()
  const input = after.sessions[0].messages.find((m) => m.text === limit)!
  expect(after.tasks.find((t) => t.id === task.id)?.status).toBe('cancelled')
  expect(after.tasks.find((t) => t.id === other.id)?.status).toBe('waiting_approval')
  expect(input.caseInfo?.feeClarification?.intentId).toBe(task.intentId)
  await page.goto(studio + 'quality/' + input.id + '?tab=metrics')
  const QA = page.locator('.td-messages')
  await expect(QA).not.toContainText('未撤回原申请')
  await button(QA, '查看原申请').click()
  await expect(page).toHaveURL(operation)
  const detail = page.locator('.op-detail')
  await expect(detail).toContainText('已取消')
  await expect(button(detail, '批准执行')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('cancelled.png'), animations: 'disabled' })
})
