import { readFile } from 'node:fs/promises'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const fits = async (view: Locator) =>
  expect(await view.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
async function fixture(page: Page, messages: string[]) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function post(path: string, data: object) {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  const { id } = await post('/sessions', { agentId: 'mia', channel: 'chat' })
  for (const text of messages) await post('/sessions/' + id + '/messages', { text })
  const before = await state()
  const session = before.sessions.find((s) => s.id === id)!
  const inputs = session.messages.filter((m) => m.role === 'user')
  const jobs = before.tasks.filter((t) => t.sessionId === id && t.status === 'waiting_approval')
  expect(jobs).toHaveLength(1)
  const task = jobs[0]
  const address = prefix + '/studio#executions/' + task.id
  const preview = page.getByRole('region', { name: '审批路径' })
  const dialog = page.getByRole('dialog')
  async function record() {
    const pending = page.waitForEvent('download')
    await button(page, '导出记录').press('Enter')
    const file = await pending
    const rows = JSON.parse(await readFile(await file.path(), 'utf8'))
    await file.delete()
    return rows.find((row: { id: string }) => row.id === task.id)
  }
  return { prefix, id, task, inputs, before, state, post, preview, dialog, record, address }
}

test('补号前改了发货条件，原句、更正、目标和导出引用可逐轮核对', async ({ page }) => {
  const words = ['没发货才退款', '已发货才退款', 'SC20260519']
  const { prefix, id, inputs, before, state, task, preview, dialog, record, address } = await fixture(
    page,
    words,
  )
  expect(task.input.shipping_status).toBe('shipped')
  await page.goto(address)
  await page.setViewportSize({ width: 320, height: 710 })
  for (const label of ['', '批准执行', '登记端侧回执']) {
    if (label) await button(preview, label).click()
    const panel = label ? dialog : preview
    await expect(panel).toContainText(words[1])
    await expect(panel).toContainText('条件更新')
    await expect(panel).toContainText('仅限已发货')
    await expect(panel).toContainText(words[0])
    await expect(panel).toContainText(words[2])
    await fits(panel)
    if (label) await page.keyboard.press('Escape')
  }
  await button(preview, '查看补充发言 1').press('Enter')
  await expect(page).toHaveURL(prefix + '/studio#sessions/' + id + '?message=' + inputs[1].id)
  await page.goBack()
  await expect(page).toHaveURL(address)
  const exported = await record()
  expect(exported.requestSource).toEqual({
    messageId: inputs[2].id,
    originalMessageId: inputs[0].id,
    supplementMessageIds: [inputs[1].id],
  })
  expect(JSON.stringify(exported)).not.toContain(words[0])
  expect(JSON.stringify(exported)).not.toContain(words[1])
  expect((await state()).tasks).toEqual(before.tasks)
})

test('先补地址后补单号，批准前显示目标地址并与落库相符', async ({ page }) => {
  const target = '北京市海淀区101号'
  const { preview, dialog, state, task, address } = await fixture(page, [
    '没发货才改地址',
    target,
    'SC20260518',
  ])
  expect(task.input.address).toBe(target)
  await page.goto(address)
  await expect(preview).toContainText(target)
  await expect(preview).toContainText('变更后地址')
  await button(preview, '批准执行').click()
  await expect(dialog.locator('.op-confirm')).toContainText(target)
  await button(dialog, '确认批准执行').click()
  await expect
    .poll(async () => (await state()).orders?.find((o) => o.id === 'SC20260518')?.address)
    .toBe(target)
})

test('改口时用当前客户发言核对任务，不能把截断的单号标为原话', async ({ page }) => {
  const correction = '不是这个，改成 SC20260519'
  const { preview, task, address, dialog } = await fixture(page, ['没发货才退款 SC20260518', correction])
  expect(task.input.orderId).toBe('SC20260519')
  await page.goto(address)
  await expect(preview).toContainText(correction)
  await expect(preview).not.toContainText('SC20260518')
  await button(preview, '批准执行').click()
  await expect(dialog.locator('.op-confirm')).toContainText(correction)
})

test('任务补号关联到同名但不同规则的意图时，禁用错误跳转且不导出关联', async ({ page }) => {
  const { id, address, preview, record, before, state } = await fixture(page, ['未发货才退款', 'SC20260518'])
  // Model a stale browser snapshot only. Keep the actual workspace untouched.
  await page.addInitScript((sessionId) => {
    const Original = window.EventSource
    window.EventSource = class extends Original {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener('snapshot', (event) => {
          const snapshot = JSON.parse(event.data) as State
          const session = snapshot.sessions.find((s) => s.id === sessionId)!
          session.intents[0].ruleId = 'retired-rule'
          Object.defineProperty(event, 'data', { value: JSON.stringify(snapshot) })
        })
      }
    }
  }, id)
  await page.goto(address)
  await expect(preview).toContainText('原请求关联无效')
  await expect(button(preview, '查看原始请求')).toHaveCount(0)
  await expect(preview).not.toContainText('未发货才退款')
  expect((await record()).requestSource).toBeUndefined()
  expect((await state()).sessions).toEqual(before.sessions)
})

test('分支回放不把等待审批当已模拟执行，保留真实失败任务并可回退', async ({ page }) => {
  const { prefix, task, inputs, state, post, address } = await fixture(page, ['未发货才退款', 'SC20260519'])
  await post('/tasks/' + task.id + '/approve', {})
  await expect.poll(async () => (await state()).tasks[0].status).toBe('failed')
  const before = await state()
  await page.goto(prefix + '/studio#quality/' + inputs.at(-1)!.id + '?tab=metrics')
  await button(page, '分支回放').click()
  const branch = page.getByRole('dialog', { name: '分支回放' })
  await button(branch, '沙盒回放').click()
  const result = branch.getByRole('article', { name: '原话重演' })
  await expect(result).toContainText('待审批，未模拟执行')
  await expect(result).not.toContainText('模拟步骤')
  const actual = branch.getByRole('region', { name: '会话任务记录' })
  await expect(actual).toContainText('SC20260519')
  await expect(actual).toContainText('失败')
  await expect(actual).toContainText('不满足发货条件')
  await page.setViewportSize({ width: 320, height: 700 })
  await fits(branch)
  await button(actual, '查看任务').click()
  await expect(page).toHaveURL(address)
  await page.goBack()
  await expect(actual).toContainText('SC20260519')
  await expect(result).toHaveCount(0)
  expect((await state()).tasks).toEqual(before.tasks)
})

test('英文窄屏分支回放区分续接与本轮任务，审批更新只改变会话记录', async ({ page }) => {
  const { prefix, task, inputs, state, post } = await fixture(page, [
    '退款 SC20260518',
    '查订单 SC20260519，退款 SC20260518',
  ])
  await page.goto(prefix + '/studio#quality?tab=metrics')
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English' }).check()
  await button(page, 'Done').click()
  await page.goto(prefix + '/studio#quality/' + inputs[1].id + '?tab=metrics')
  await page.setViewportSize({ width: 320, height: 700 })
  await button(page, 'Branch replay').click()
  const branch = page.getByRole('dialog', { name: 'Branch replay' })
  const records = branch.getByRole('region', { name: 'Conversation task records' })
  const resumed = records.locator('.fork-record').filter({ hasText: 'Resumed task' })
  const own = records.locator('.fork-record').filter({ hasText: 'New task' })
  await expect(resumed).toContainText('order.refund SC20260518')
  await expect(own).toContainText('order.query SC20260519')
  await expect(own).toContainText('Completed')
  await button(branch, 'Replay in sandbox').click()
  const replay = branch.getByRole('article', { name: 'Original replay' })
  await expect(replay.getByText(/Simulated step/)).toHaveText('Simulated step · order.query')
  const original = await replay.innerText()
  await post('/tasks/' + task.id + '/approve', {})
  await expect(resumed).toContainText('Completed')
  expect(await replay.innerText()).toBe(original)
  expect((await state()).tasks).toHaveLength(2)
  await fits(branch)
})
