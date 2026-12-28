import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import type { State } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
test('从事件还原历史轮次，手动复测和修正，正式用例与重复收录互联', async ({ page, request }) => {
  const session = await (
    await request.post('/api/sessions', { data: { agentId: 'mia', channel: 'chat' } })
  ).json()
  const first = '查询订单 SC20260519'
  for (const text of [first, '查物流 SC20260519'])
    expect(
      (await request.post('/api/sessions/' + session.id + '/messages', { data: { text } })).ok(),
    ).toBeTruthy()
  const state: State = await (await request.get('/api/state')).json()
  const event = state.events.find((e) => e.type === 'execution.completed' && e.sessionId === session.id)!
  await page.goto('/studio#quality/e:' + event.id + '?tab=cases')
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('.bc-origin')).toContainText(first)
  await expect(dialog.locator('.bc-origin')).not.toContainText('查物流')
  await dialog.getByLabel('预期意图').selectOption('logistics.query')
  await button(page, '分配给我').click()
  await dialog.getByLabel('期望结果').fill('期望给出物流进度')
  await button(page, '确认收录').click()
  await expect(dialog).toHaveAccessibleName('案例详情')
  const url = page.url()
  await button(page, '复测路由').click()
  await expect(dialog.locator('.bc-result')).toContainText('复测失败')
  await dialog.getByLabel('处理状态').selectOption('review')
  await dialog.getByLabel('预期意图').selectOption('order.query')
  await dialog.getByLabel('处理备注').fill('已核对用户原意')
  await expect(button(page, '复测路由')).toBeDisabled()
  await button(page, '保存修改').click()
  await expect(dialog.locator('.bc-result')).toContainText('未复测')
  await button(page, '复测路由').click()
  await expect(dialog.locator('.bc-result')).toContainText('复测通过')
  await button(page, '转为正式用例').click()
  await button(page, '查看正式用例').click()
  await expect(dialog.getByLabel('用户输入')).toHaveValue(first)
  await page.goBack()
  await expect(page).toHaveURL(url)
  await button(page, '原会话').click()
  await expect(page.locator('.turn[data-match]')).toContainText(first)
  await page.locator('.turn[data-match] .turn-links').getByRole('button', { name: '收录 Badcase' }).click()
  await expect(dialog.getByRole('alert')).toContainText('这条问题已收录')
  await expect(button(page, '确认收录')).toBeDisabled()
  await button(page, '打开已有案例').click()
  await expect(page).toHaveURL(url)
  await expect(dialog.getByLabel('处理备注')).toHaveValue('已核对用户原意')
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible()
  await page.getByLabel('搜索案例').fill('已核对用户原意')
  await expect(page.locator('.bc-row')).toHaveCount(1)
  await page.locator('.bc-row').click()
  await page.keyboard.press('Escape')
  await expect(page.getByLabel('搜索案例')).toHaveValue('已核对用户原意')
})

test('窄屏英文编辑器可用，远端编辑冲突保护本地内容', async ({ page, request }) => {
  await page.setViewportSize({ width: 350, height: 780 })
  await page.goto('/studio#quality?tab=cases')
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English' }).check()
  await button(page, 'Done').click()
  await button(page, 'New case').click()
  const dialog = page.getByRole('dialog')
  const unique = '售后申请 ' + randomUUID()
  await dialog.locator('textarea').first().fill(unique)
  await dialog.getByRole('combobox', { name: 'Expected intent' }).selectOption('order.refund')
  await button(page, 'Save case').click()
  await expect(dialog).toHaveAccessibleName('Case details')
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  const current = (await (await request.get('/api/badcases')).json()).find(
    (c: { text: string }) => c.text === unique,
  )
  const notes = dialog.getByLabel('Notes')
  await notes.fill('我的本地修改')
  const edit = await request.post('/api/badcases/' + current.id, {
    data: { updatedAt: current.updatedAt, notes: '同步的记录' },
  })
  expect(edit.ok()).toBe(true)
  await expect(dialog.getByRole('alert')).toContainText('This case has changed')
  await expect(notes).toHaveValue('我的本地修改')
  await button(page, 'Load latest version').click()
  await expect(notes).toHaveValue('同步的记录')
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible()
  expect(
    await page.locator('.bc-page').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1)
  await page.getByRole('searchbox', { name: 'Search cases' }).fill(unique)
  await expect(page.locator('.bc-row')).toHaveCount(1)
  await page.reload()
  await expect(button(page, 'New case')).toBeVisible()
})

test('从轮次、会话和事件取消收录后回到来源，直接打开链接则回列表', async ({ page, request }) => {
  const session = await (
    await request.post('/api/sessions', { data: { agentId: 'mia', channel: 'chat' } })
  ).json()
  const text = '查物流 SC20260519 ' + randomUUID()
  expect((await request.post('/api/sessions/' + session.id + '/messages', { data: { text } })).ok()).toBe(
    true,
  )
  const state: State = await (await request.get('/api/state')).json()
  const event = state.events.find((e) => e.type === 'message.received' && e.sessionId === session.id)!
  const dialog = page.getByRole('dialog')
  await page.goto('/studio#quality?tab=metrics')
  await page.getByLabel('搜索轮次').fill(session.id)
  await page.locator('.tm-item').filter({ hasText: text }).click()
  await expect(dialog.locator('.tm-copy')).toContainText(text)
  const turn = page.url()
  await button(page, '收录 Badcase').click()
  await expect(dialog.locator('.bc-origin')).toContainText(text)
  await page.keyboard.press('Escape')
  await expect(page).toHaveURL(turn)
  await expect(dialog.locator('.tm-copy')).toContainText(text)
  await button(page, '定位原话').click()
  const message = page.locator('.turn[data-match]')
  await expect(message).toContainText(text)
  const original = page.url()
  await message.getByRole('button', { name: '收录 Badcase' }).click()
  await expect(dialog.locator('.bc-origin')).toContainText(text)
  await button(page, '取消').click()
  await expect(page).toHaveURL(original)
  await expect(message).toContainText(text)
  await button(page, '返回上一页').click()
  await expect(dialog.locator('.tm-copy')).toContainText(text)
  await page.goto('/studio#trace/' + event.id)
  await button(page, '收录 Badcase').click()
  await expect(dialog.locator('.bc-origin')).toContainText(text)
  const link = page.url()
  await page.keyboard.press('Escape')
  await expect(page).toHaveURL('/studio#trace/' + event.id)
  await expect(button(page, '收录 Badcase')).toBeVisible()
  const direct = await page.context().newPage()
  await direct.goto(link)
  await expect(direct.locator('.bc-origin')).toContainText(text)
  await button(direct, '取消').click()
  await expect(direct).toHaveURL('/studio#quality?tab=cases')
  await expect(button(direct, '新建案例')).toBeVisible()
})

test('从同一会话转为正式用例后，问题案例复用原链接与结果，重新进入仍可跳转', async ({ page, request }) => {
  const post = async (path: string, data: object) => {
    const response = await request.post('/api' + path, { data })
    expect(response.ok()).toBeTruthy()
    return response.json()
  }
  const { id: sessionId } = await post('/sessions', { agentId: 'mia', channel: 'chat' })
  const text = 'SC' + String(Date.now())
  for (const message of ['查物流', text])
    await post('/sessions/' + sessionId + '/messages', { text: message })
  const state = async (): Promise<State> => (await request.get('/api/state')).json()
  const session = (await state()).sessions.find((s) => s.id === sessionId)!
  const { id: messageId } = session.messages.findLast((m) => m.role === 'user')!
  const expected = 'logistics.query'
  const { ids } = await post('/evaluations/collect', {
    source: { kind: 'turn', sessionId },
    agentId: 'mia',
    rows: [{ id: messageId, text, expected }],
  })
  const [original] = await post('/evaluations/run', { ids })
  expect(original.passed).toBeTruthy()
  const issue = await post('/badcases', {
    sessionId,
    messageId,
    expected,
    cause: 'intent',
    status: 'closed',
    outcome: '',
    notes: '',
    owner: '',
  })
  await page.goto('/studio#quality/' + issue.id + '?tab=cases')
  await button(page, '转为正式用例').click()
  await expect(button(page, '查看正式用例')).toBeVisible()
  await page.reload()
  await button(page, '查看正式用例').click()
  await expect(page).toHaveURL(new RegExp('#evaluations/' + original.id))
  await expect(page.getByRole('dialog').getByLabel('用户输入')).toHaveValue(text)
  const after = (await state()).evaluations.filter((e) => e.text === text)
  expect(after).toEqual([original])
})
