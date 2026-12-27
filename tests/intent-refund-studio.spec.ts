import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { withdrawalMessage } from '../web/requestEvidence'
import { newWorkspace } from './commitFixture'

const orderId = 'SC20260518'
const other = 'SC20260519'
const withdraw = '麻烦取消一下我的退款申请 ' + orderId
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
const cap = 'warehouse.refund'
const fits = async (el: Locator) =>
  expect(await el.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
async function english(page: Page) {
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
}
async function setup(page: Page, url?: string) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const post = async (path: string, data: object) =>
    expect((await page.request.post(api + path, { data })).ok(), path).toBeTruthy()
  if (url) {
    const before = await state()
    const agent = before.agents.find((a) => a.id === 'mia')!
    await post('/capabilities', {
      id: cap,
      name: '仓库退款',
      kind: 'http',
      risk: 'high',
      description: '',
      enabled: true,
      method: 'POST',
      url,
      timeoutMs: 60000,
      idempotent: true,
    })
    await post('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, cap] })
    await post('/rules', { ...before.rules.find((r) => r.type === 'order.refund'), capabilityId: cap })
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
  await expect(await send('请退款 ' + orderId)).toContainText('需人工审批')
  const task = (await state()).tasks[0]
  const link = prefix + '/studio#executions/' + task.id
  await page.setViewportSize({ width: 320, height: 780 })
  await page.goto(link)
  await button(page.locator('.ad-preview'), '批准执行').click()
  const confirm = button(page.getByRole('dialog'), '确认批准执行')
  await expect(confirm).toBeEnabled()
  const current = async () => (await state()).tasks.find((t) => t.id === task.id)!
  return { task, send, confirm, current, state, guest, prefix, link }
}

for (const rejected of [false, true])
  test(
    rejected ? '外部收到撤回后返回 HTTP 400，幂等任务也不能重试' : '顾客在外部已接收退款后请求撤回',
    async ({ page }, info) => {
      const calls: string[] = []
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      const peer = createServer(async (req, res) => {
        let body = ''
        for await (const part of req) body += part
        calls.push(JSON.parse(body).orderId)
        await gate
        if (rejected) {
          res.writeHead(400, { 'content-type': 'application/json' }).end('{}')
          return
        }
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ orderId: other, operation: 'order.refund', message: '已退款' }))
      }).listen(0, '127.0.0.1')
      try {
        await once(peer, 'listening')
        const { task, current, state, confirm, send, guest, link, prefix } = await setup(
          page,
          'http://127.0.0.1:' + (peer.address() as AddressInfo).port + '/refund',
        )
        await confirm.click()
        await expect.poll(() => calls).toEqual([orderId])
        await expect(await send(withdraw)).toContainText('无法确认是否撤回')
        const detail = page.locator('.op-detail')
        const alert = detail.locator('.withdrawal-note')
        await expect(alert).toContainText('尚不能确认撤回是否生效')
        await alert.evaluate((el) => el.scrollIntoView({ block: 'center' }))
        await page.screenshot({ animations: 'disabled', path: info.outputPath('live.png') })
        const now = await state()
        const request = now.sessions[0].messages.find((m) => m.text === withdraw)!
        expect(now.tasks[0]).toMatchObject({
          status: 'running',
          attempts: 1,
          withdrawalRequest: { messageId: request.id, at: request.createdAt },
        })
        await expect(detail).not.toContainText('此任务已取消，未执行。')
        await fits(alert)
        release()
        if (rejected) {
          await expect.poll(async () => (await current()).status).toBe('failed')
          await expect(alert).toContainText('勿按原申请重试')
          await expect(button(detail, '重试')).toHaveCount(0)
          await expect(detail.locator('.op-progress')).toContainText('撤回未确认')
          await page.reload()
          await expect(alert).toContainText('勿按原申请重试')
          await expect(button(detail, '重试')).toHaveCount(0)
          expect(calls).toEqual([orderId])
          return
        }
        await expect.poll(async () => (await current()).status).toBe('uncertain')
        const open = button(detail, '核实订单结果')
        await open.click()
        const dialog = page.getByRole('dialog')
        await expect(dialog).toContainText('客户已请求撤回')
        await expect(dialog).toContainText('请核实实际处理结果')
        await fits(dialog)
        await page.screenshot({ animations: 'disabled', path: info.outputPath('review.png') })
        const choice = dialog.getByRole('radio', { name: '已执行', exact: true })
        const note = dialog.getByLabel('核实依据')
        await choice.check()
        await note.fill('第一轮核实草稿')
        const save = button(dialog, '确认已执行')
        await expect(save).toBeEnabled()
        const before = (await current()).updatedAt
        const another = '请撤回退款申请 ' + orderId
        await expect(await send(another)).toContainText('撤回')
        await expect(save).toBeDisabled()
        await expect(dialog).toContainText('撤回请求已更新')
        await page.screenshot({ animations: 'disabled', path: info.outputPath('changed.png') })
        const held = await current()
        expect(held.updatedAt).toBeGreaterThan(before)
        expect(held.status).toBe('uncertain')
        await button(dialog, '取消').click()
        const locate = button(detail, '查看撤回原话')
        await locate.press('Enter')
        const latest = (await state()).sessions[0].messages.findLast((m) => m.text === another)!
        await expect(page).toHaveURL(prefix + '/studio#sessions/' + task.sessionId + '?message=' + latest.id)
        await expect(page.locator('.turn[data-match=true]')).toContainText(another)
        await button(page, '返回审批').press('Enter')
        await expect(page).toHaveURL(link)
        await expect(locate).toBeFocused()
        await open.click()
        await expect(choice).not.toBeChecked()
        await expect(note).toHaveValue('')
        await choice.check()
        await note.fill('人工核对本机仓库流水')
        await save.click()
        await expect(dialog).toBeHidden()
        await expect(alert).toContainText('操作已执行，撤回请求不会自动回滚结果')
        await expect(guest.locator('.portal-turn[data-outcome=executed]')).toContainText(orderId)
        await expect(guest.locator('.portal-stream')).not.toContainText('人工核对本机仓库流水')
        await page.reload()
        await english(page)
        await expect(alert).toContainText('Withdrawal requested')
        await expect(alert).toContainText('does not reverse it')
        await expect(alert.locator('time')).not.toContainText(/月|日/)
        await fits(alert)
        await alert.evaluate((el) => el.scrollIntoView({ block: 'center' }))
        await page.screenshot({ animations: 'disabled', path: info.outputPath('executed-en.png') })
        expect(calls).toEqual([orderId])
      } finally {
        release()
        peer.closeAllConnections()
        peer.close()
      }
    },
  )

test('无报价申请在批准前撤回，保留原任务并定位撤回语句，重提不串单', async ({ page }, info) => {
  const { task, send, confirm, current, state, prefix } = await setup(page)
  await confirm.focus()
  await expect(await send(withdraw)).toContainText('撤回')
  const dialog = page.getByRole('dialog')
  await expect(confirm).toBeDisabled()
  await expect(dialog).toContainText('当前操作已失效')
  await expect(dialog).toContainText('客户已请求撤回')
  await expect(dialog).toContainText('此任务已取消，未执行。')
  await expect(dialog).not.toContainText(/费用授权|报价/)
  await expect(button(dialog, '返回')).toBeFocused()
  await page.screenshot({ animations: 'disabled', path: info.outputPath('cancelled.png') })
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  expect(await current()).toMatchObject({ status: 'cancelled', attempts: 0 })
  await expect(await send('请重新申请退款 ' + orderId)).toContainText('需人工审批')
  const latest = (await state()).tasks.filter((t) => t.capabilityId === 'order.refund')
  expect(latest).toHaveLength(2)
  const next = latest.find((t) => t.id !== task.id)!
  expect(next.status).toBe('waiting_approval')
  // A damaged reference is still a hold. Validate the jump independently
  // against copies of this real session without changing its data or network.
  const session = (await state()).sessions[0]
  const old = await current()
  const turn = session.messages.find((m) => m.text === withdraw)!
  const ref = old.withdrawalRequest!
  expect(withdrawalMessage(old, session)).toBe(turn.id)
  expect(
    withdrawalMessage({ ...old, withdrawalRequest: { ...ref, at: ref.at + 1 } }, session),
  ).toBeUndefined()
  expect(withdrawalMessage({ ...next, withdrawalRequest: ref }, session)).toBeUndefined()
  expect(withdrawalMessage(old, { ...session, messages: [...session.messages, turn] })).toBeUndefined()
  const rows = page.locator('.op-selectable')
  await expect(rows.filter({ hasText: '客户已请求撤回' })).toHaveCount(1)
  await expect(page.locator('.op-selectable[aria-pressed=true]')).toContainText('客户已请求撤回')
  await button(page.locator('.op-detail'), '查看撤回原话').click()
  await expect(page.locator('.turn[data-match=true]')).toContainText(withdraw)
  await button(page, '返回审批').click()
  await page.goto(prefix + '/studio#executions/' + next.id)
  await expect(button(page.locator('.ad-preview'), '批准执行')).toBeEnabled()
  await expect(page.locator('.op-detail .withdrawal-note')).toHaveCount(0)
  await page.goto(prefix + '/studio#sessions/' + task.sessionId)
  const tools = page.locator('.tool-call')
  await expect(tools).toHaveCount(2)
  const first = tools.filter({ hasText: '客户已请求撤回' })
  await expect(first).toContainText('已取消')
  await fits(first)
  await first.getByRole('button').click()
  await expect(dialog).toContainText('此任务已取消，未执行。')
  await expect(dialog).not.toContainText('费用授权')
  await page.keyboard.press('Escape')
  await english(page)
  const previous = tools.filter({ hasText: 'Withdrawal requested' })
  await expect(previous).toHaveCount(1)
  await fits(previous)
  await previous.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.screenshot({ animations: 'disabled', path: info.outputPath('session-en.png') })
})
