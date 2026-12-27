import { test, expect, type Page, type Locator } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'
const a = 'SC20260518',
  b = 'SC20260519'
const choice = '撤回上一笔退款'
const button = (s: Page | Locator, name: string) => s.getByRole('button', { name, exact: true })
async function setup(page: Page, mode?: 'mixed' | 'delay') {
  const { prefix } = await newWorkspace(page)
  const state = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
  if (mode === 'delay') {
    const agent = (await state()).agents.find((a) => a.id === 'mia')!
    const flow = {
      id: 'choice-review',
      name: '退款稍后办理',
      enabled: true,
      nodes: [
        { id: 'refund', type: 'trigger', label: '退款', value: 'order.refund', x: 0, y: 0 },
        { id: 'later', type: 'wait', label: '等待', value: '30000', x: 200, y: 0 },
        { id: 'submit', type: 'capability', label: '提交', value: 'order.refund', x: 400, y: 0 },
      ],
      edges: [
        { id: 'one', source: 'refund', target: 'later' },
        { id: 'two', source: 'later', target: 'submit' },
      ],
    }
    expect((await page.request.post(prefix + '/api/flows', { data: flow })).ok()).toBeTruthy()
    expect(
      (await page.request.post(prefix + '/api/agents', { data: { ...agent, flowId: flow.id } })).ok(),
    ).toBeTruthy()
  }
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
  await expect(await send('请退款 ' + a)).toContainText('需人工审批')
  await expect(await send('请退款 ' + b)).toContainText('需人工审批')
  if (mode === 'mixed') await expect(await send('请取消订单 ' + a)).toContainText('需人工审批')
  const initial = await state()
  const first = initial.tasks.find((t) => t.input.orderId === a && t.capabilityId === 'order.refund')!
  const link = prefix + '/studio#executions/' + first.id
  await page.setViewportSize({ width: 320, height: 780 })
  await page.goto(link)
  const panel = page.locator('.ad-preview')
  await button(panel, '批准执行').click()
  const dialog = page.getByRole('dialog')
  const approve = button(dialog, '确认批准执行')
  await expect(approve).toBeEnabled()
  await approve.focus()
  return { state, send, guest, prefix, first, link, panel, dialog, approve }
}
const fits = async (el: Locator) =>
  expect(await el.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
const approval = (id: string) => '**/api/tasks/' + id + '/approve'

test('两笔退款等待明确单号，旧确认失效，补号只撤回指定一笔', async ({ page }, info) => {
  const { send, state, first, dialog, approve, panel, link, prefix } = await setup(page)
  await expect(await send(choice)).toContainText('完整订单号')
  const waiting = await state()
  const question = waiting.sessions[0].messages.find((m) => m.text === choice)!
  expect(waiting.tasks.map((t) => t.withdrawalChoice?.messageId)).toEqual([question.id, question.id])
  await expect(dialog).toContainText('撤回待确认')
  await expect(dialog).toContainText('本次确认已失效')
  await expect(approve).toBeDisabled()
  await expect(button(dialog, '返回')).toBeFocused()
  await fits(dialog)
  await page.screenshot({ path: info.outputPath('waiting.png'), animations: 'disabled' })
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  const rows = page.locator('.op-selectable')
  await expect(rows.filter({ hasText: '撤回待确认' })).toHaveCount(2)
  const detail = page.locator('.op-detail')
  const locate = button(detail, '查看澄清原话')
  await locate.press('Enter')
  await expect(page).toHaveURL(prefix + '/studio#sessions/' + first.sessionId + '?message=' + question.id)
  await expect(page.locator('.turn[data-match=true]')).toContainText(choice)
  const bar = page.locator('.session-attention')
  await expect(bar.locator('.approve')).toHaveCount(2)
  await expect(bar).toContainText('撤回待确认')
  await expect(bar).not.toContainText('需要审批')
  await fits(bar)
  await page.screenshot({ path: info.outputPath('conversation.png'), animations: 'disabled' })
  await button(page, '返回审批').press('Enter')
  await expect(page).toHaveURL(link)
  await expect(locate).toBeFocused()
  await page.reload()
  await expect(locate).toBeVisible()
  await button(panel, '批准执行').click()
  const ack = dialog.getByRole('checkbox')
  await expect(approve).toBeDisabled()
  await ack.check()
  await expect(approve).toBeEnabled()
  await expect(await send(a)).toContainText('撤回')
  await expect(approve).toBeDisabled()
  await expect(dialog).toContainText('此任务已取消，未执行。')
  await expect(dialog).not.toContainText('撤回待确认')
  await button(dialog, '返回').click()
  await expect(rows.filter({ hasText: '撤回待确认' })).toHaveCount(0)
  await button(detail, '查看撤回原话').click()
  await expect(page.locator('.turn[data-match=true]')).toContainText(a)
  await button(page, '返回审批').click()
  await expect(button(detail, '查看撤回原话')).toBeFocused()
  const jobs = (await state()).tasks
  expect(jobs.find((t) => t.id === first.id)).toMatchObject({ status: 'cancelled', attempts: 0 })
  expect(jobs.find((t) => t.input.orderId === b)).toMatchObject({ status: 'waiting_approval', attempts: 0 })
})

test('管理员需重新核对后才能在澄清中批准，订单、版本、英文回显一致', async ({ page }, info) => {
  const { send, state, first, dialog, approve, panel } = await setup(page, 'mixed')
  await send(choice)
  await expect(approve).toBeDisabled()
  const tasks = (await state()).tasks
  const version = tasks.find((t) => t.id === first.id)?.withdrawalChoiceVersion
  expect(version).toBeTruthy()
  const unrelated = tasks.find((t) => t.capabilityId === 'order.cancel')!
  expect(unrelated.withdrawalChoice).toBeUndefined()
  await button(dialog, '返回').click()
  await expect(page.locator('.op-selectable').filter({ hasText: '撤回待确认' })).toHaveCount(2)
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await button(panel, 'Approve').click()
  const submit = button(dialog, 'Confirm approval')
  await expect(submit).toBeDisabled()
  await expect(dialog).toContainText('Withdrawal unclear')
  await expect(dialog).toContainText('original request is still active')
  await expect(dialog).toContainText(a)
  await fits(dialog)
  await page.screenshot({ path: info.outputPath('review-en.png'), animations: 'disabled' })
  await dialog.getByRole('checkbox').check()
  const receipt = page.waitForResponse(approval(first.id))
  await submit.click()
  const response = await receipt
  expect(response.ok()).toBeTruthy()
  expect(response.request().postDataJSON()).toEqual({ withdrawalChoiceId: version })
  await expect
    .poll(async () => (await state()).tasks.find((t) => t.id === first.id)?.status)
    .toBe('completed')
  expect(
    (await state()).tasks
      .filter((t) => t.id !== first.id)
      .every((t) => t.status === 'waiting_approval' && !t.attempts),
  ).toBe(true)
})

test('撤回问句出现又撤销后仍拒绝在途旧批准，返回重开才可提交', async ({ page }, info) => {
  const { send, state, first, dialog, approve, panel } = await setup(page)
  let unblock!: () => void
  const gate = new Promise<void>((resolve) => {
    unblock = resolve
  })
  let held = false
  const path = approval(first.id)
  // Hold transport only. The actual server answers both approval attempts.
  await page.route(
    path,
    async (route) => {
      held = true
      await gate
      await route.continue()
    },
    { times: 1 },
  )
  const result = page.waitForResponse(path)
  try {
    await approve.click()
    await expect.poll(() => held).toBe(true)
    await send(choice)
    await expect(dialog).toContainText('撤回待确认')
    await send('我没让你撤回')
    await expect(dialog).not.toContainText('撤回待确认')
  } finally {
    unblock()
  }
  const r = await result
  expect(r.request().postDataJSON()).toEqual({ withdrawalChoiceId: null })
  expect(r.status()).toBe(409)
  await expect(dialog.getByRole('alert')).toContainText('撤回确认状态已变化')
  await expect(approve).toBeDisabled()
  await expect(button(dialog, '返回')).toBeEnabled()
  await page.screenshot({ path: info.outputPath('conflict.png'), animations: 'disabled' })
  const tasks = (await state()).tasks
  expect(tasks.every((t) => t.status === 'waiting_approval' && !t.attempts)).toBe(true)
  await button(dialog, '返回').click()
  await button(panel, '批准执行').click()
  await expect(approve).toBeEnabled()
  await expect(dialog.getByRole('checkbox')).toHaveCount(0)
  const fresh = page.waitForResponse(path)
  await approve.click()
  const response = await fresh
  expect(response.ok()).toBeTruthy()
  expect(response.request().postDataJSON()).toEqual({
    withdrawalChoiceId: tasks.find((t) => t.id === first.id)!.withdrawalChoiceVersion,
  })
})

test('DSL 等待任务暂停后出现撤回澄清，继续也须核对，取消入口保留', async ({ page }, info) => {
  const { send, state, first, dialog, approve } = await setup(page, 'delay')
  const current = async () => (await state()).tasks.find((t) => t.id === first.id)!
  const detail = page.locator('.op-detail')
  await approve.click()
  await button(detail, '暂停').click()
  await expect.poll(async () => (await current()).status).toBe('paused')
  await send(choice)
  await expect(detail.locator('.withdrawal-note')).toContainText('撤回待确认')
  const held = await current()
  await expect(button(detail, '取消任务')).toBeEnabled()
  await button(detail, '继续').click()
  const resume = button(dialog, '确认继续')
  await expect(resume).toBeDisabled()
  await expect(dialog).toContainText('原申请仍有效')
  await expect(dialog).toContainText('恢复后将按原计划继续处理任务')
  await page.screenshot({ path: info.outputPath('paused.png'), animations: 'disabled' })
  await dialog.getByRole('checkbox').check()
  const call = page.waitForResponse('**/api/tasks/' + first.id + '/resume')
  await resume.click()
  const r = await call
  expect(r.ok()).toBeTruthy()
  expect(r.request().postDataJSON()).toEqual({ withdrawalChoiceId: held.withdrawalChoiceVersion })
  await expect(await send(a)).toContainText('撤回')
  expect(await current()).toMatchObject({ status: 'cancelled', attempts: 0 })
})

test('409返回当前版本后原位重绑完整审核快照，再次确认使用新版本', async ({ page }) => {
  const { send, state, first, dialog, approve } = await setup(page)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const path = approval(first.id)
  await page.route(path, async (route) => {
    await gate
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        error: '撤回决定版本已变化，请核对最新状态。',
        errorCode: 'withdrawal_stale',
        currentVersion: (await state()).tasks.find((task) => task.id === first.id)?.withdrawalChoiceVersion ?? null,
      }),
    })
  }, { times: 1 })
  const response = page.waitForResponse(path)
  await approve.click()
  await send(choice)
  release()
  const conflict = await response
  expect(conflict.status()).toBe(409)
  const current = (await state()).tasks.find((task) => task.id === first.id)!
  expect(current.withdrawalChoiceVersion).toBeTruthy()
  await expect(dialog.getByRole('alert')).toContainText('版本已变化')
  const acknowledgement = dialog.getByRole('checkbox')
  await expect(acknowledgement).toBeVisible()
  await expect(acknowledgement).not.toBeChecked()
  await expect(approve).toBeDisabled()
  await acknowledgement.check()
  await expect(approve).toBeEnabled()
  const retry = page.waitForResponse(path)
  await approve.click()
  const accepted = await retry
  expect(accepted.ok()).toBeTruthy()
  expect(accepted.request().postDataJSON()).toEqual({
    withdrawalChoiceId: current.withdrawalChoiceVersion,
  })
})
