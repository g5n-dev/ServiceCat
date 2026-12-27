import { test, expect, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

test('费用上限先澄清，裸单号不恢复申请，访客明确接受后客服只批准新原话', async ({ page }, info) => {
  const { prefix } = await newWorkspace(page)
  const state = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
  const guest = await page.context().newPage()
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
  await guest.setViewportSize({ width: 320, height: 740 })
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  const replies = guest.locator('.portal-turn.assistant')
  async function send(text: string) {
    const count = await replies.count()
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(replies).toHaveCount(count + 1)
    await expect(guest.getByLabel('输入消息')).toHaveValue('')
    return replies.last()
  }
  const id = 'SC20260518'
  const held = '申请退款 ' + id + '，手续费最多一元'
  const confirmed = '费用已确认，请退款 ' + id
  const reply = await send(held)
  await expect(reply).toContainText('费用条件尚未核实')
  await expect(reply).toContainText(confirmed)
  await expect(reply).not.toContainText('已退款')
  expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  await guest.screenshot({ path: info.outputPath('limit.png'), animations: 'disabled' })
  await send(id)
  expect((await state()).tasks.filter((t) => t.approval)).toHaveLength(0)
  await send(confirmed)
  const {
    tasks,
    sessions: [session],
  } = await state()
  const approvals = tasks.filter((t) => t.approval)
  expect(approvals).toHaveLength(1)
  const [write] = approvals
  expect(write).toMatchObject({
    capabilityId: 'order.refund',
    status: 'waiting_approval',
    input: { text: confirmed, orderId: id },
  })
  expect(session.intents.find((i) => i.id === write.intentId)?.messageId).toEqual(
    session.messages.find((m) => m.role === 'user' && m.text === confirmed)?.id,
  )
  await page.goto(prefix + '/studio#executions/' + write.id)
  await button(page, '批准执行').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText(confirmed)
  await expect(dialog).not.toContainText(held)
  await dialog.getByRole('button', { name: '确认批准执行' }).click()
  await expect(guest.locator('.portal-stream')).toContainText('已退款')
  expect((await state()).tasks.filter((t) => t.capabilityId === 'order.refund').map((t) => t.status)).toEqual(
    ['completed'],
  )
  await guest.screenshot({ path: info.outputPath('receipt.png'), animations: 'disabled' })
})
