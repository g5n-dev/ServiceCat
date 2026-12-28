import { expect, test, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (p: Page | Locator, name: string) => p.getByRole('button', { name, exact: true })
const fits = async (view: Locator) =>
  expect(await view.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
const fee = '退款 SC20260518，需要手续费吗？'
const shop = '北京门店的'
const member = '那会员呢？'
const other = '那上海门店呢？'
const query = '北京门店会员退款手续费'
async function fixture(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio#'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function post(path: string, data: object = {}) {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), await r.text()).toBeTruthy()
    return r.json()
  }
  const r = await page.request.put(api + '/knowledge/tenant/documents/beijing-member', {
    data: {
      title: query,
      keywords: ['退款', '手续费', '退款手续费'],
      content: query + '每笔3元。',
      publish: true,
    },
  })
  expect(r.ok(), await r.text()).toBeTruthy()
  await post('/policy', { ...(await state()).policy, approval: 'all' })
  const { id } = await post('/sessions', { agentId: 'mia', channel: 'chat' })
  for (const text of [fee, shop, member, other]) await post('/sessions/' + id + '/messages', { text })
  const before = await state()
  const session = before.sessions.find((s) => s.id === id)!
  const inputs = session.messages.filter((m) => m.role === 'user')
  const jobs = inputs.map((m) =>
    before.tasks.find((t) => t.intentId === session.intents.find((i) => i.messageId === m.id)?.id)!,
  )
  const task = jobs[2]
  expect(task).toMatchObject({ status: 'waiting_approval', input: { text: query } })
  const address = studio + 'executions/' + task.id
  const conversation = studio + 'sessions/' + session.id
  const panel = page.locator('.ad-preview')
  const dialog = page.getByRole('dialog')
  await page.goto(address)
  await expect(panel).toBeVisible()
  await page.setViewportSize({ width: 320, height: 780 })
  return { state, post, studio, conversation, address, panel, dialog, inputs, jobs, task }
}

test('审批确认显示完整检索词和原始询价，单独通过该轮后可核对质检回执', async ({ page }, info) => {
  const { panel, dialog, studio, inputs, task, state } = await fixture(page)
  await button(panel, '批准执行').click()
  await expect(dialog).toContainText(member)
  await page.screenshot({ path: info.outputPath('approval.png'), animations: 'disabled' })
  await expect(dialog.getByText(query, { exact: true })).toBeVisible()
  await expect(dialog).toContainText(fee)
  await expect(dialog).toContainText(shop)
  await expect(dialog).not.toContainText(other)
  await fits(dialog)
  await button(dialog, '确认批准执行').click()
  await expect.poll(async () => (await state()).tasks.find((t) => t.id === task.id)?.status).toBe('completed')
  const done = await state()
  expect(done.tasks.filter((t) => t.status === 'waiting_approval')).toHaveLength(3)
  await page.goto(studio + 'quality/' + inputs[2].id + '?tab=metrics')
  const citation = page.locator('.td-messages .recorded-citation')
  await citation.locator('summary').click()
  await expect(citation).toContainText(query + '每笔3元')
  await expect(citation).toContainText(member)
})

test('回到会话聚焦待审短追问，可以逐轮查看前文再回到同一任务', async ({ page }, info) => {
  const { panel, conversation, inputs, address } = await fixture(page)
  await button(panel, '回到会话').click()
  await expect(page.locator('.transcript')).toContainText(member)
  await page.screenshot({ path: info.outputPath('focus.png'), animations: 'disabled' })
  await expect(page).toHaveURL(conversation + '?message=' + inputs[2].id)
  await expect(page.locator('.turn[data-match=true]')).toContainText(member)
  await expect(page.locator('.session-attention .approve')).toHaveCount(1)
  await expect(page.locator('.session-attention')).toContainText(query)
  await button(page, '返回审批').click()
  await expect(page).toHaveURL(address)
  const origin = page.locator('.op-facts button[data-session-message]')
  await origin.press('Enter')
  await expect(page).toHaveURL(conversation + '?message=' + inputs[2].id)
  await page.reload()
  await expect(page.locator('.turn[data-match=true]')).toBeFocused()
  await button(page, '返回审批').press('Enter')
  await expect(page).toHaveURL(address)
  await expect(origin).toBeFocused()
  for (const [i, label] of ['查看原始请求', '查看补充发言 1'].entries()) {
    await button(panel, label).press('Enter')
    await expect(page).toHaveURL(conversation + '?message=' + inputs[i].id)
    await expect(page.locator('.turn[data-match=true]')).toContainText(inputs[i].text)
    await button(page, '返回审批').press('Enter')
    await expect(page).toHaveURL(address)
    await expect(button(panel, label)).toBeFocused()
  }
})

test('打开审批后前文被另一窗口撤回，不能误批，仍可取消', async ({ page }, info) => {
  const { panel, dialog, post, jobs, state, task } = await fixture(page)
  await button(panel, '批准执行').click()
  await expect(dialog).toContainText(query)
  await post('/tasks/' + jobs[0].id + '/cancel')
  await expect(button(dialog, '确认批准执行')).toBeDisabled()
  await expect(dialog).toContainText('追问依据已变化')
  await expect(dialog.locator('.op-confirm')).not.toContainText(query)
  await page.screenshot({ path: info.outputPath('revoked.png'), animations: 'disabled' })
  await button(dialog, '返回').click()
  await expect(button(panel, '批准执行')).toBeDisabled()
  await expect(button(panel, '查看原始请求')).toHaveCount(0)
  await button(panel, '取消任务').click()
  await button(dialog, '确认取消任务').click()
  await expect.poll(async () => (await state()).tasks.find((t) => t.id === task.id)?.status).toBe('cancelled')
  expect((await state()).tasks.every((t) => t.attempts === 0)).toBe(true)
})

test('英文窄屏保留追问范围和返回入口，直接地址不会凭空生成返回操作', async ({ page }, info) => {
  const { panel, dialog, inputs, conversation, address } = await fixture(page)
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await button(panel, 'Approve').click()
  await expect(dialog).toContainText('Proposed search')
  await expect(button(dialog, 'Confirm approval')).toBeEnabled()
  await expect(dialog.getByText(query, { exact: true })).toBeVisible()
  await fits(dialog)
  await page.screenshot({ path: info.outputPath('approval-en.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await fits(panel)
  await button(panel, 'View original request').click()
  await expect(page).toHaveURL(conversation + '?message=' + inputs[0].id)
  await expect(button(page, 'Back to approval')).toBeVisible()
  await fits(page.locator('.session-context').filter({ has: button(page, 'Back to approval') }))
  // A copied URL has no task history. Reloading the original tab keeps
  // its exact approval and should also restore keyboard focus.
  const copy = await page.context().newPage()
  await copy.goto(page.url())
  await expect(copy.locator('.turn[data-match=true]')).toContainText(fee)
  await expect(button(copy, 'Back to approval')).toHaveCount(0)
  await expect(button(copy, '返回审批')).toHaveCount(0)
  await copy.close()
  await page.reload()
  const turn = page.locator('.turn[data-match=true]')
  await expect(turn).toContainText(fee)
  await expect(turn).toBeFocused()
  await button(page, 'Back to approval').press('Enter')
  await expect(page).toHaveURL(address)
  await expect(button(panel, 'View original request')).toBeFocused()
})
