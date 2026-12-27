import { test, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { retainedEvidence } from '../web/requestEvidence'
import { newWorkspace } from './commitFixture'

const a = 'SC20260518',
  b = 'SC20260519'
const requests = ['请退款 ' + a, '请退款 ' + b, '请取消订单 ' + a]
const disputes = [
  '请撤回 ' + a + ' 的退款申请',
  '请撤回 ' + b + ' 的退款申请',
  '请撤回 ' + a + ' 的取消订单申请',
]
const button = (el: Page | Locator, name: string) => el.getByRole('button', { name, exact: true })
const fits = async (el: Locator) =>
  expect(await el.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
const cases = [
  { kind: 'retain', text: b + ' 的退款申请保留并请撤回 ' + a + ' 的退款申请', watch: 1, cancel: 0 },
  { kind: 'same', text: a + ' 退款申请保留，取消订单申请撤回', watch: 0, cancel: 2 },
  { kind: 'inquiry', text: '撤回 ' + a + ' 的退款申请，' + b + ' 的退款进度呢？', watch: 1, cancel: 0 },
  { kind: 'pair', text: '请保留 ' + a + ' 的退款申请，保留 ' + b + ' 的退款申请', watch: 1, cancel: -1 },
  { kind: 'single', text: '请保留 ' + b + ' 的退款申请', watch: 1, cancel: -1 },
]

async function gateReading(page: Page, api: string, initial: State) {
  const post = async (path: string, data: object) =>
    expect((await page.request.post(api + path, { data })).ok(), path).toBeTruthy()
  const agent = initial.agents.find((u) => u.id === 'mia')!
  const flowId = 'handoff-review'
  const nodes = [
    ['trigger', '*'],
    ['condition', 'intent=order.query'],
    ['capability', 'order.query'],
    ['condition', 'intent=order.refund'],
    ['capability', 'order.refund'],
    ['capability', 'order.cancel'],
    ['reply', '{{result}}'],
  ]
  const edges: [number, number, string?][] = [
    [0, 1],
    [1, 2, 'yes'],
    [1, 3, 'no'],
    [3, 4, 'yes'],
    [3, 5, 'no'],
    [2, 6],
    [4, 6],
    [5, 6],
  ]
  await post('/flows', {
    id: flowId,
    name: '订单操作与状态查询',
    enabled: true,
    nodes: nodes.map(([type, value], i) => ({ type, value, id: 'n' + i, label: value, x: i * 170, y: 90 })),
    edges: edges.map(([start, end, branch], i) => ({
      id: 'e' + i,
      source: 'n' + start,
      target: 'n' + end,
      branch,
    })),
  })
  await post('/agents', { ...agent, flowId })
  await post('/policy', { ...initial.policy, approval: 'all' })
}

for (const { kind, text, watch, cancel } of cases)
  test('人工接待后分别核对三笔申请的处置与来源 · ' + kind, async ({ page }, info) => {
    test.slow()
    const { prefix } = await newWorkspace(page)
    const api = prefix + '/api'
    const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
    const inquiry = kind === 'inquiry'
    const pair = kind === 'pair'
    if (inquiry) await gateReading(page, api, await state())
    const guest = await page.context().newPage()
    for (const p of [page, guest]) await p.setViewportSize({ width: 320, height: 780 })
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
    }
    for (const request of requests) await send(request)
    await button(guest, '转人工').click()
    await expect(button(guest, '已转人工')).toBeVisible()
    for (const dispute of disputes) await send(dispute, true)
    const before = await state()
    const live = before.sessions[0]
    const jobs = requests.map((_, i) =>
      before.tasks.find(
        (t) =>
          t.input.orderId === (i === 1 ? b : a) &&
          t.capabilityId === (i === 2 ? 'order.cancel' : 'order.refund'),
      )!,
    )
    jobs.forEach((t, i) =>
      expect(t).toMatchObject({
        status: 'waiting_approval',
        attempts: 0,
        withdrawalChoice: { human: true, messageId: live.messages.find((m) => m.text === disputes[i])!.id },
      }),
    )
    const studio = prefix + '/studio#'
    const session = studio + 'sessions/' + live.id
    await page.goto(session)
    await button(page, '恢复 AI').click()
    await expect(button(guest, '转人工')).toBeVisible()
    const link = (index: number) => studio + 'executions/' + jobs[index].id
    await page.goto(link(watch))
    const detail = page.locator('.op-detail')
    const note = detail.locator('.withdrawal-note')
    const panel = page.locator('.ad-preview')
    const dialog = page.getByRole('dialog')
    const submit = button(dialog, '确认批准执行')
    await button(panel, '批准执行').click()
    await dialog.getByRole('checkbox').check()
    await expect(submit).toBeEnabled()
    await send(text)
    await expect(submit).toBeDisabled()
    await expect(dialog).toContainText('本次确认已失效')
    await fits(dialog)
    await button(dialog, '返回').click()
    if (cancel >= 0) await expect(replies.last()).toContainText('撤回')
    await expect(replies.last()).not.toContainText(/物流|已发货|没有匹配/)
    const now = await state()
    const chat = now.sessions[0]
    const message = chat.messages.find((m) => m.text === text)!
    const current = jobs.map((j) => now.tasks.find((t) => t.id === j.id)!)
    const kept = current[watch]
    current.forEach((t, i) => {
      expect(t.attempts).toBe(0)
      if (i === cancel)
        expect(t).toMatchObject({ status: 'cancelled', withdrawalRequest: { messageId: message.id } })
      else {
        expect(t.status).toBe('waiting_approval')
        expect(!!t.withdrawalChoice?.human).toBe(pair ? i === 2 : i !== watch || inquiry)
      }
    })
    const jump = async (label: string, source: string, task: number) => {
      const control = button(note, label)
      await control.press('Enter')
      const id = chat.messages.find((m) => m.text === source)!.id
      await expect(page).toHaveURL(session + '?message=' + id)
      await expect(page.locator('.turn[data-match=true]')).toContainText(source)
      if (!inquiry) {
        const attention = page.locator('.session-attention .approve')
        await expect(attention).toHaveCount(pair && source === text ? 2 : 1)
        const selected = attention.filter({
          hasText: task === 0 && source !== text ? a : watch === 0 ? a : b,
        })
        await expect(selected).toHaveCount(1)
        await expect(selected).toContainText('客户确认保留 · 仍需审批')
        await expect(selected).not.toContainText('撤回待确认')
      }
      await button(page, '返回审批').press('Enter')
      await expect(page).toHaveURL(link(task))
      await expect(control).toBeFocused()
    }
    await page.reload()
    if (!inquiry) {
      await expect(replies.last()).toContainText('保留')
      await expect(note).toContainText('客户确认保留')
      await expect(note).toContainText(text)
      await expect(note).not.toContainText('撤回待确认')
      await note.evaluate((n) => n.scrollIntoView({ block: 'center' }))
      await page.screenshot({ path: info.outputPath('kept.png'), animations: 'disabled' })
      await fits(note)
      await jump('查看保留原话', text, watch)
      await jump('查看人工接待原话', disputes[watch], watch)
      expect(retainedEvidence(kept, chat)?.current.id).toBe(message.id)
      expect(
        retainedEvidence(
          {
            ...current[pair ? 2 : watch === 0 ? 1 : 0],
            withdrawalChoice: undefined,
            withdrawalChoiceVersion: kept.withdrawalChoiceVersion,
          },
          chat,
        ),
      ).toBeUndefined()
      expect(retainedEvidence(kept, { ...chat, messages: [...chat.messages, message] })).toBeUndefined()
      await button(panel, '批准执行').click()
      await expect(dialog).toContainText('原申请仍需审批')
      await expect(dialog.getByRole('checkbox')).toHaveCount(0)
      await expect(submit).toBeEnabled()
      await button(dialog, '返回').click()
    } else {
      await expect(note).toContainText('撤回待确认')
      const read = now.tasks.find((t) => t.capabilityId === 'order.query')!
      expect(read).toMatchObject({ status: 'waiting_approval', attempts: 0, input: { orderId: b } })
      await page.goto(studio + 'executions/' + read.id)
      await button(panel, '批准执行').click()
      await expect(dialog).toContainText('仅查询本次会话中的操作记录')
      await submit.click()
      await expect(dialog).toBeHidden()
      await expect
        .poll(async () => (await state()).tasks.find((t) => t.id === read.id)?.status)
        .toBe('completed')
      await expect(button(detail, '查看引用的订单操作')).toBeVisible()
      await button(detail, '查看引用的订单操作').press('Enter')
      await expect(page).toHaveURL(link(watch))
      await expect(note).toContainText(disputes[watch])
      await button(detail, '返回查询任务').press('Enter')
      await expect(page).toHaveURL(studio + 'executions/' + read.id)
      await expect(button(detail, '查看引用的订单操作')).toBeFocused()
      const checked = await state()
      expect(checked.tasks.find((t) => t.id === read.id)).toMatchObject({ status: 'completed', attempts: 1 })
      expect(checked.tasks.filter((t) => t.id !== read.id).every((t) => !t.attempts)).toBeTruthy()
    }
    if (cancel >= 0) {
      await page.goto(link(cancel))
      await expect(note).toContainText('此任务已取消，未执行。')
      await expect(note).toContainText(cancel === 2 ? '取消订单' : '退款')
      await jump('查看撤回原话', text, cancel)
    }
    if (pair) {
      await page.goto(link(0))
      await expect(note).toContainText('客户确认保留 · 退款 · ' + a)
      await jump('查看人工接待原话', disputes[0], 0)
    }
    if (kind === 'retain') {
      await page.goto(link(watch))
      await button(page, '外观与语言').click()
      await page.getByRole('radio', { name: 'English', exact: true }).check()
      await button(page, 'Done').click()
      await expect(note).toContainText('The original request still needs approval.')
      await fits(note)
      await button(note, 'View confirmation to keep').press('Enter')
      await expect(page).toHaveURL(session + '?message=' + message.id)
      await button(page, 'Back to approval').press('Enter')
      await expect(button(note, 'View confirmation to keep')).toBeFocused()
    }
    expect(await (await guest.request.get(api + '/client/state')).text()).not.toMatch(
      /retainedWithdrawal|withdrawalChoice|withdrawalRequest/,
    )
  })
