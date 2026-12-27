import { test, expect, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const original = '继续取消订单'
const replacement = '查订单 SC20260519'
async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const created = await page.request.post(api + '/sessions', {
    data: { name: '跨轮审批访客', agentId: 'mia', channel: 'voice' },
  })
  expect(created.ok()).toBe(true)
  const { id } = await created.json()
  for (const text of ['取消订单 SC20260518', '查物流 SC20260519', original, '未来消息']) {
    const sent = await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })
    expect(sent.ok()).toBe(true)
  }
  const before = await state()
  const anchor = before.sessions.find((s) => s.id === id)!.messages.find((m) => m.text === original)!
  const address = prefix + '/studio#quality/' + anchor.id + '?tab=metrics'
  await page.goto(address)
  const open = page.getByRole('button', { name: '分支回放', exact: true })
  await open.click()
  const dialog = page.getByRole('dialog', { name: '分支回放' })
  const button = (name: string) => dialog.getByRole('button', { name, exact: true })
  const input = dialog.getByLabel('本轮改写')
  const follow = dialog.getByRole('textbox', { name: '追加追问 1' })
  const run = button('沙盒回放')
  const outcome = (name: string) => dialog.getByRole('article', { name })
  const unchanged = async () => {
    const after = await state()
    expect(after.tasks).toEqual(before.tasks)
    expect(after.sessions).toEqual(before.sessions)
    expect(after.orders).toEqual(before.orders)
  }
  return { open, address, dialog, button, input, follow, run, outcome, unchanged }
}

test('对照原轮和改写，插问查单后接回原审批，编辑规则往返保留草稿且无业务写入', async ({ page }) => {
  const { open, address, dialog, button, input, follow, run, outcome, unchanged } = await setup(page)
  await expect(input).toBeFocused()
  await dialog.getByText('带入前文', { exact: false }).click()
  const history = dialog.getByRole('listitem')
  await expect(history).toHaveText(['取消订单 SC20260518', '查物流 SC20260519'])
  await expect(dialog).not.toContainText('未来消息')
  await run.click()
  const previous = outcome('原话重演')
  await expect(previous).toContainText('续接原轮 1 · 无新增操作')
  await expect(previous).toContainText('SC20260518')
  await input.fill(replacement)
  await expect(previous).toHaveCount(0)
  await button('追加追问').click()
  await expect(follow).toBeFocused()
  await expect(run).toBeDisabled()
  await follow.fill(original)
  await run.click()
  await expect(dialog).toContainText('本轮意图或执行状态有变化')
  await expect(previous).toContainText('SC20260518')
  await expect(outcome('改写后')).toContainText('order.query SC20260519')
  await expect(outcome('追加追问 1')).toContainText('续接原轮 1 · 无新增操作')
  await expect(outcome('追加追问 1')).toContainText('SC20260518')
  await expect(page).toHaveURL(address)
  await button('编辑意图规则').click()
  await expect(page.getByRole('dialog', { name: '编辑意图' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(input).toHaveValue(replacement)
  await expect(follow).toHaveValue(original)
  await expect(previous).toHaveCount(0)
  await expect(page).toHaveURL(address)
  await run.click()
  await expect(outcome('改写后')).toContainText('order.query SC20260519')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(open).toBeVisible()
  await unchanged()
})

test('窄屏回放失败可重试，转人工后停止追问，还原并移除追问清除结果', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 690 })
  const { dialog, button, input, follow, run, outcome, unchanged } = await setup(page)
  await input.fill('转人工客服')
  await button('追加追问').click()
  await follow.fill(replacement)
  await page.route('**/evaluations/branch', (r) => r.abort(), { times: 1 })
  await run.click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(follow).toHaveValue(replacement)
  await run.click()
  await expect(dialog).toContainText('已结束或转人工，后续追问未执行。')
  await expect(outcome('追加追问 1')).toHaveCount(0)
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  expect(await dialog.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(1)
  await button('还原本轮').click()
  await expect(input).toHaveValue(original)
  await expect(follow).toHaveValue(replacement)
  await expect(dialog.getByRole('article')).toHaveCount(0)
  await button('移除追问 1').click()
  await expect(input).toBeFocused()
  await expect(follow).toHaveCount(0)
  await run.click()
  await expect(outcome('原话重演')).toContainText('续接原轮 1')
  await unchanged()
})
