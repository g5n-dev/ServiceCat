import { test, expect, type Locator, type Page } from '@playwright/test'
import type { State } from '../shared'
import { refundBlockSource } from '../web/requestEvidence'
import { newWorkspace } from './commitFixture'

const a = 'SC20260518',
  b = 'SC20260519'
const partial = '请撤回 ' + b + ' 的退款申请，保留取消订单申请'
const complete = '请撤回 ' + b + ' 的退款申请，保留 ' + a + ' 的取消订单申请'
const human = '请撤回 ' + b + ' 的退款申请'
const next = a + ' 的退款进度呢？'
const button = (el: Page | Locator, name: string) => el.getByRole('button', { name, exact: true })
const fits = async (el: Locator) =>
  expect(await el.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)

for (const mode of ['cancel', 'complete', 'english'])
  test('退款撤回与未补齐的保留指令分别核对 · ' + mode, async ({ page }, info) => {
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
    const cancelA = before.tasks.find((t) => t.capabilityId === 'order.cancel')!
    const old = job.withdrawalChoiceVersion!
    expect(before.tasks.filter((t) => t.withdrawalChoice?.human)).toHaveLength(3)
    const route = studio + 'sessions/' + live.id
    const target = studio + 'executions/' + job.id
    await desk.goto(route)
    await button(desk, '恢复 AI').click()
    await expect(button(guest, '转人工')).toBeVisible()
    await page.goto(target)
    const panel = page.locator('.ad-preview')
    const dialog = page.getByRole('dialog')
    const detail = page.locator('.op-detail')
    const note = detail.locator('.withdrawal-note')
    const approve = button(panel, '批准执行')
    const submit = button(dialog, '确认批准执行')
    await approve.click()
    await dialog.getByRole('checkbox').check()
    await expect(submit).toBeEnabled()
    const reply = await send(partial)
    await expect(reply).toContainText(b)
    await expect(reply).toContainText('不会执行')
    await expect(reply).toContainText('尚未取消')
    await expect(submit).toBeDisabled()
    await expect(dialog).toContainText('本次确认已失效')
    await expect(dialog).toContainText('原申请不会执行')
    await expect(dialog).toContainText(partial)
    await expect(dialog).toContainText(human)
    await fits(dialog)
    await button(dialog, '返回').press('Enter')
    const current = async () => (await state()).tasks.find((t) => t.id === job.id)!
    const bar = desk.locator('.session-attention .approve')
    const selected = page.locator('.op-selectable[aria-pressed=true]')
    async function protectedView() {
      await expect(approve).toBeDisabled()
      await expect(button(panel, '取消任务')).toBeEnabled()
      await expect(note).toContainText(partial)
      await expect(selected).toContainText('退款已拦截')
      await expect(selected).not.toContainText('撤回待确认')
      await expect(detail).not.toContainText('撤回待确认')
      await expect(bar.filter({ hasText: b })).toContainText('退款已拦截')
      await expect(bar.filter({ hasText: '撤回待确认' })).toHaveCount(2)
    }
    await protectedView()
    await page.reload()
    await desk.reload()
    await protectedView()
    await note.evaluate((n) => n.scrollIntoView({ block: 'center' }))
    await page.screenshot({ path: info.outputPath('blocked.png'), animations: 'disabled' })
    await fits(note)
    const snapshot = await state()
    const session = snapshot.sessions[0]
    const source = (text: string) => session.messages.find((m) => m.text === text && m.role === 'user')!
    const held = await current()
    expect(held).toMatchObject({
      status: 'waiting_approval',
      attempts: 0,
      refundApplicationWithdrawn: true,
      withdrawalChoice: { messageId: source(human).id, human: true },
      refundWithdrawalSource: { messageId: source(partial).id, at: source(partial).createdAt },
    })
    expect(held.withdrawalChoiceVersion).not.toBe(old)
    expect(snapshot.tasks.filter((t) => t.refundApplicationWithdrawn).map((t) => t.id)).toEqual([job.id])
    expect(
      refundBlockSource(held, { ...session, messages: [...session.messages, source(partial)] }),
    ).toBeUndefined()
    expect(
      refundBlockSource(
        { ...held, refundWithdrawalSource: { messageId: source(human).id, at: source(human).createdAt } },
        session,
      ),
    ).toBeUndefined()
    const endpoint = api + '/tasks/' + job.id
    if (mode === 'cancel') {
      for (const withdrawalChoiceId of [old, held.withdrawalChoiceVersion]) {
        const response = await page.request.post(endpoint + '/approve', { data: { withdrawalChoiceId } })
        expect(response.status()).toBe(409)
        if (withdrawalChoiceId !== old) expect((await response.json()).error).toContain('原申请不会执行')
        expect(await current()).toMatchObject({ status: 'waiting_approval', attempts: 0 })
      }
      await button(panel, '取消任务').click()
      await expect(dialog).toContainText('本次不会执行退款')
      await send(next)
      await expect(button(dialog, '确认取消任务')).toBeDisabled()
      await button(dialog, '返回').click()
      await expect(button(note, '查看后续消息')).toBeVisible()
      const duration = await send('撤回' + b + '的退款申请需要多久？')
      await expect(duration).toContainText(b)
      await expect(duration).toContainText('待办尚未取消')
      await expect(duration).toContainText('无法确认')
      await protectedView()
      expect((await current()).refundWithdrawalSource).toEqual(held.refundWithdrawalSource)
    }
    const jump = async (label: string, words: string, fullPath = target, back = '返回审批') => {
      const control = button(note, label)
      await control.press('Enter')
      await expect(page).toHaveURL(route + '?message=' + source(words).id)
      await expect(page.locator('.turn[data-match=true]')).toContainText(words)
      await button(page, back).press('Enter')
      await expect(page).toHaveURL(fullPath)
      await expect(control).toBeFocused()
    }
    await jump('查看撤回原话', partial)
    await jump('查看人工接待原话', human)
    await expect(approve).toContainText('已拦截')
    const goBack = button(panel, '回到会话')
    await goBack.press('Enter')
    await expect(page).toHaveURL(route + '?message=' + source(partial).id)
    await expect(page.locator('.session-attention .approve')).toHaveCount(1)
    await expect(page.locator('.session-attention')).toContainText('退款已拦截')
    await button(page, '返回审批').press('Enter')
    await expect(goBack).toBeFocused()
    if (mode === 'english') {
      await button(page, '外观与语言').click()
      await page.getByRole('radio', { name: 'English', exact: true }).check()
      await button(page, 'Done').click()
      await expect(selected).toContainText('Refund blocked')
      await expect(note).toContainText('The refund will not run')
      await expect(button(panel, 'Approve')).toBeDisabled()
      await expect(button(panel, 'Cancel task')).toBeEnabled()
      await fits(detail)
      await jump('View withdrawal message', partial, target, 'Back to approval')
    } else if (mode === 'complete') {
      const final = await send(complete)
      await expect(final).toContainText('保留')
      await expect(final).toContainText('已撤回')
      await expect(note).toContainText('此任务已取消，未执行。')
      const updated = await state()
      const closed = updated.tasks.find((t) => t.id === job.id)!
      expect(closed.withdrawalRequest?.messageId).toBe(
        updated.sessions[0].messages.find((m) => m.text === complete)!.id,
      )
      await page.goto(studio + 'executions/' + cancelA.id)
      await expect(note).toContainText('客户确认保留 · 取消订单 · ' + a)
      await expect(approve).toBeEnabled()
      await expect(bar).toHaveCount(2)
      await expect(bar.filter({ hasText: '撤回待确认' })).toHaveCount(1)
    } else {
      const latest = await current()
      expect(latest.refundWithdrawalSource).toEqual(held.refundWithdrawalSource)
      await button(panel, '取消任务').click()
      const result = page.waitForResponse('**/tasks/' + job.id + '/cancel')
      await button(dialog, '确认取消任务').click()
      const response = await result
      expect(response.ok()).toBeTruthy()
      expect(response.request().postDataJSON()).toEqual({
        withdrawalChoiceId: latest.withdrawalChoiceVersion,
      })
      await expect(dialog).toBeHidden()
      await expect(note).toContainText('此任务已取消，未执行。')
      await page.reload()
      await jump('查看撤回原话', partial)
      await expect(bar).toHaveCount(2)
    }
    expect(
      (await state()).tasks.filter((t) => t.capabilityId !== 'order.query').every((t) => !t.attempts),
    ).toBeTruthy()
    expect(await (await guest.request.get(api + '/client/state')).text()).not.toMatch(
      /refundWithdrawalSource|refundApplicationWithdrawn|withdrawalChoice|withdrawalRequest/,
    )
  })
