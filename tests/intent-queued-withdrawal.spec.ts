import { test, expect, type Page, type Locator } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'
const a = 'SC20260518',
  b = 'SC20260519'
const single = '请撤回 ' + a + ' 的退款申请'
const both = '请撤回 ' + b + ' 的退款申请，撤回 ' + a + ' 的退款申请'
const button = (s: Page | Locator, name: string) => s.getByRole('button', { name, exact: true })
async function setup(page: Page, dual = false) {
  const { prefix } = await newWorkspace(page)
  const state = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()

  const agent = (await state()).agents.find((a) => a.id === 'mia')!
  const flow = {
    id: 'queued-withdrawal',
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
  const guest = await page.context().newPage()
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
  const orders = dual ? [a, b] : [a]
  for (const id of orders) await expect(await send('请退款 ' + id)).toContainText('需人工审批')
  const initial = await state()
  const session = initial.sessions[0]
  const jobs = orders.map((id) =>
    initial.tasks.find((t) => t.sessionId === session.id && t.input.orderId === id)!,
  )
  const studio = prefix + '/studio#'
  const chat = studio + 'sessions/' + session.id
  const link = (i: number) => studio + 'executions/' + jobs[i].id
  const desk = await page.context().newPage()
  for (const p of [page, desk, guest]) await p.setViewportSize({ width: 320, height: 780 })
  await desk.goto(chat)
  const tool = desk.locator('.tool-call')
  await expect(tool).toHaveCount(orders.length)
  const detail = page.locator('.op-detail')
  const panel = detail.locator('.ad-preview')
  const dialog = page.getByRole('dialog')
  for (const [i, order] of orders.entries()) {
    await page.goto(link(i))
    await expect(panel).toContainText(order)
    await button(panel, '批准执行').press('Enter')
    await button(dialog, '确认批准执行').click()
    await expect(panel.locator('.ad-anchor')).toHaveText('已批准 · 排队中')
    await expect(tool.nth(i)).toContainText('已批准 · 排队中')
    if (dual && !i) {
      await button(detail, '暂停').click()
      await expect(panel.locator('.ad-anchor')).toHaveText('已批准 · 已暂停')
    }
  }
  const approved = await state()
  const approvedTimes = jobs.map((job) => approved.tasks.find((t) => t.id === job.id)!.approvedAt)
  expect(approvedTimes.every((time) => typeof time === 'number')).toBe(true)
  return { page, desk, guest, chat, link, jobs, state, send, tool, panel, detail, dialog, approvedTimes }
}

async function fits(el: Locator) {
  expect(await el.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
}

for (const mode of ['single', 'dual', 'stale'])
  test('排队中的审批记录和客户撤回结果彼此独立 · ' + mode, async ({ page }, info) => {
    test.slow()
    const dual = mode === 'dual'
    const { link, chat, jobs, state, send, tool, panel, detail, dialog, approvedTimes } = await setup(
      page,
      dual,
    )
    const text = dual ? both : single
    const graph = dialog.locator('.ad-inspect')
    const pending = dialog.locator('.ad-node.live:not([aria-label])')
    if (mode === 'stale') {
      await button(detail, '取消任务').press('Enter')
      await button(dialog, '确认取消任务').focus()
    } else {
      await button(panel, '查看分支图').press('Enter')
      await expect(graph).toContainText('审批已通过，任务正在排队，尚未执行。')
      await expect(pending).toHaveCount(0)
    }
    const answer = await send(text)
    await expect(answer).toContainText('撤回')
    for (const job of jobs) await expect(answer).toContainText(String(job.input.orderId))
    if (mode === 'stale') {
      await expect(button(dialog, '确认取消任务')).toBeDisabled()
      await expect(button(dialog, '返回')).toBeFocused()
      await expect(dialog).toContainText('此任务已取消，未执行。')
      await button(dialog, '返回').press('Enter')
      await expect(panel).toBeFocused()
    } else {
      await expect(graph).toContainText('审批通过后，任务在执行前已取消。')
      await expect(dialog.locator('.ad-summary strong')).toContainText(' · ' + (dual ? b : a))
      await expect(dialog).not.toContainText('执行仍需确认')
      await expect(pending).toHaveCount(0)
      await fits(dialog)
      await page.screenshot({ path: info.outputPath('graph.png'), animations: 'disabled' })
    }
    const after = await state()
    const message = after.sessions
      .find((s) => s.id === jobs[0].sessionId)!
      .messages.find((m) => m.text === text)!
    for (const i of dual ? [1, 0] : [0]) {
      const job = after.tasks.find((t) => t.id === jobs[i].id)!
      expect(job).toMatchObject({
        status: 'cancelled',
        attempts: 0,
        approvedAt: approvedTimes[i],
        withdrawalRequest: { messageId: message.id, at: message.createdAt },
      })
      await expect(tool.nth(i)).toContainText('批准后已取消 · 未执行')
      if (i === 0 && dual) await page.goto(link(i))
      if (mode === 'stale' || (i === 0 && dual)) await button(panel, '查看分支图').press('Enter')
      await button(dialog, '查看撤回原话').press('Enter')
      await expect(page).toHaveURL(chat + '?message=' + message.id)
      const turn = page.locator('.turn[data-match=true]')
      await expect(turn).toContainText(text)
      await expect(turn).toBeFocused()
      await page.reload()
      await button(page, '返回审批').press('Enter')
      await expect(page).toHaveURL(link(i))
      await expect(button(detail, '查看撤回原话')).toBeFocused()
      await expect(panel.locator('.ad-anchor')).toHaveText('批准后已取消 · 未执行')
      await expect(panel.locator('[aria-current=step]')).toContainText('审批时选择')
      await expect(button(detail, '继续')).toHaveCount(0)
      await expect(button(detail, '批准执行')).toHaveCount(0)
      await fits(detail)
    }
    await button(page, '外观与语言').click()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await button(page, 'Done').click()
    await expect(panel).toContainText('Cancelled after approval · Not executed')
    await button(panel, 'View branches').press('Enter')
    await expect(graph).toContainText('The task was approved, then cancelled before it ran.')
    await expect(pending).toHaveCount(0)
    await fits(dialog)
    await page.screenshot({ path: info.outputPath('graph-en.png'), animations: 'disabled' })
  })

test('人工撤回过的暂停项确认保留后恢复仍须复审', async ({ page }, info) => {
  test.slow()
  const { desk, guest, link, jobs, state, send, panel, detail, tool } = await setup(page, true)
  await page.goto(link(0))
  await button(guest, '转人工').click()
  await expect(button(guest, '已转人工')).toBeVisible()
  for (const id of [a, b]) await send('请撤回' + id + '的退款申请', true)
  await expect(detail.locator('.withdrawal-note')).toContainText('人工接待')
  await button(desk, '恢复 AI').click()
  await expect(button(guest, '转人工')).toBeVisible()
  const keep = '请撤回' + b + '的退款申请，保留' + a + '的退款申请'
  await send(keep)
  await expect(panel.locator('.ad-anchor')).toHaveText('已暂停 · 恢复后需审批')
  await expect(detail.locator('.op-progress')).toContainText('原审批已失效')
  await expect(detail.locator('.withdrawal-note')).toContainText(keep)
  await expect(tool.first()).toContainText('已暂停 · 恢复后需审批')
  await expect(tool.last()).toContainText('批准后已取消 · 未执行')
  await fits(detail)
  await panel.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.screenshot({ path: info.outputPath('held.png'), animations: 'disabled' })
  const retained = (await state()).sessions
    .find((s) => s.id === jobs[0].sessionId)!
    .messages.find((m) => m.text === keep)!
  const version = 'retained:' + retained.id
  const command = async (action: 'resume' | 'approve', control: Locator) => {
    const received = page.waitForResponse('**/api/tasks/' + jobs[0].id + '/' + action)
    await control.press('Enter')
    const response = await received
    expect(response.ok()).toBe(true)
    expect(response.request().postDataJSON()).toEqual({ withdrawalChoiceId: version })
  }
  await command('resume', button(detail, '继续'))
  await expect(button(panel, '批准执行')).toBeEnabled()
  const after = await state()
  const [first, second] = jobs.map((j) => after.tasks.find((t) => t.id === j.id)!)
  expect(first).toMatchObject({ status: 'waiting_approval', attempts: 0 })
  expect(first.approvedAt).toBeUndefined()
  expect(second).toMatchObject({ status: 'cancelled', attempts: 0 })
  expect(first.withdrawalChoiceVersion).toBe(version)
  await button(panel, '批准执行').click()
  const review = page.getByRole('dialog')
  await expect(review).toContainText(keep)
  await command('approve', button(review, '确认批准执行'))
  const reviewed = await state()
  const decisions = reviewed.events.filter(
    (e) => e.type === 'task.control' && e.taskId === first.id && e.data.reviewedWithdrawal === version,
  )
  // The resume command checks the version but only a subsequent approval
  // can authorize this retained request for dispatch.
  expect(decisions.map((e) => e.data.action)).toEqual(['approve'])
  const resumed = reviewed.events.find(
    (e) => e.type === 'task.control' && e.taskId === first.id && e.data.action === 'resume',
  )
  expect(resumed).toBeDefined()
  expect(resumed!.data.reviewedWithdrawal).toBeUndefined()
  await expect
    .poll(async () => (await state()).tasks.find((t) => t.id === first.id)?.status, {
      timeout: 45_000,
      intervals: [200, 500, 1000, 2000],
    })
    .toBe('completed')
  const final = await state()
  expect(final.tasks.find((t) => t.id === first.id)?.attempts).toBe(1)
  expect(final.tasks.find((t) => t.id === second.id)).toMatchObject({ status: 'cancelled', attempts: 0 })
})
