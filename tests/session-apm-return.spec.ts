import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

test('会话 APM 查看会话与事件列表均定位当前选中轮，返回保持节点和会话', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const created = await page.request.post(api + '/sessions', {
    data: { agentId: 'mia', channel: 'voice', name: '回看历史轮次' },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = await created.json()
  const send = async (text: string) => {
    const result = await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })
    expect(result.ok()).toBeTruthy()
  }
  const original = '查询昨天的订单'
  await send('查询物流')
  await send(original)
  for (let n = 0; n < 7; n++) await send(n % 2 ? '营业时间' : original)
  const state: State = await (await page.request.get(api + '/state')).json()
  const target = state.sessions.find((s) => s.id === id)!.messages.filter((m) => m.role === 'user')[1]
  const studio = prefix + '/studio'
  await page.goto(studio + '#trace/' + id + '?tab=voice&view=apm')
  const turn = page.getByLabel('选择轮次')
  await turn.selectOption(target.id)
  const node = page.locator('.apm-node[data-kind=intent]').first()
  await node.click()
  await expect(node).toHaveAttribute('aria-pressed', 'true')
  const link = page.url()
  const event = new URLSearchParams(new URL(link).hash.split('?')[1]).get('node')!
  expect(event).toBeTruthy()
  const checkApm = async () => {
    await expect(page).toHaveURL(link)
    await expect(turn).toHaveValue(target.id)
    await expect(node).toHaveAttribute('aria-pressed', 'true')
  }
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const checkMessage = async () => {
    await expect(page).toHaveURL(studio + '#sessions/' + id + '?message=' + target.id)
    const match = page.locator('.transcript [data-match] .bubble')
    await expect(match).toContainText(original)
    await expect(match).toBeInViewport()
  }
  await click('查看会话')
  await checkMessage()
  await page.goBack()
  await checkApm()
  await click('事件列表')
  const detail = page.locator('.op-detail')
  await expect(page.locator('.op-page h1')).toHaveText('语音链路追踪')
  await expect(detail).toContainText(event)
  await expect(page.locator('.op-event[aria-pressed=true] code')).toHaveText('intent.recognized')
  await send('查询物流')
  await detail.getByRole('button', { name: '回看历史轮次' }).click()
  await checkMessage()
  const inspector = page.locator('.inspector')
  await expect(inspector.locator('.intent-title')).toContainText('order.query')
  await expect(inspector.locator('.intent h3')).toContainText('第 2 轮')
  await expect(page.locator('.conversation .session-context')).toContainText('第 2 轮')
  await inspector.getByRole('button', { name: '会话 APM' }).click()
  await expect(turn).toHaveValue(target.id)
  await page.goBack()
  await checkMessage()
  await inspector.getByRole('button', { name: '查看全部' }).click()
  const targetTrace = state.events.find((e) => e.id === event)!.traceId
  await expect(detail).toContainText(targetTrace)
  await page.goBack()
  await checkMessage()
  await page.goBack()
  await expect(detail).toContainText(event)
  await detail.getByRole('button', { name: '查看轮次' }).click()
  await expect(page.locator('.td-title h2')).toHaveText('轮次 2')
  await click('定位原话')
  await checkMessage()
  await page.goBack()
  await expect(page.locator('.td-title h2')).toHaveText('轮次 2')
  await page.keyboard.press('Escape')
  await expect(detail).toContainText(event)
  await page.goBack()
  await checkApm()

  // An event detail can open a DAG node grouping several events.
  // Returning to the list should retain the specific event within that node.
  await page.locator('.apm-node[data-kind=policy]').first().click()
  await expect(page.locator('.apm-events button')).toHaveCount(2)
  await page.locator('.apm-events button').last().click()
  const chosen = page.locator('.op-event[aria-pressed=true] code')
  await expect(chosen).toHaveText('capability.matched')
  const secondary = state.events.find(
    (e) => e.type === 'capability.matched' && e.traceId === state.events.find((e) => e.id === event)?.traceId,
  )!
  await expect(detail).toContainText(secondary.id)
  await click('会话 APM')
  await expect(turn).toHaveValue(target.id)
  await click('事件列表')
  await expect(chosen).toHaveText('capability.matched')
  await expect(detail).toContainText(secondary.id)

  const replies = state.sessions.find((s) => s.id === id)!.messages
  const reply = replies.find((m) => m.turnId === target.id && m.role === 'assistant')
  expect(reply).toBeDefined()
  const conversation = studio + '#sessions/' + id
  await page.goto(conversation + '?message=' + reply!.id)
  await expect(inspector.locator('.intent-title')).toContainText('order.query')
  await expect(inspector.locator('.intent h3')).toContainText('第 2 轮')
  await click('查看完整会话')
  await expect(inspector.locator('.intent-title')).toContainText('logistics.query')
  await page.goto(conversation + '?message=expired')
  await expect(page.getByText('未找到此消息')).toBeVisible()
  await expect(inspector.locator('.intent-title')).toHaveCount(0)
  await expect(inspector.locator('.stage')).toHaveCount(0)
  await expect(inspector.getByRole('button', { name: '会话 APM' })).toBeDisabled()
  await expect(inspector.getByRole('button', { name: '查看全部' })).toBeDisabled()
})
