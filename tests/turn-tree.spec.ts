import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'

async function workspace(page: Page) {
  const slug = 'turns-' + randomUUID().slice(0, 8)
  const root = '/t/' + slug
  const password = randomUUID()
  const created = await page.request.post('/api/tenants', { data: { slug, name: '轮次隔离测试', password } })
  expect(created.ok()).toBeTruthy()
  const api = root + '/api'
  const post = async (path: string, data: unknown) => {
    const r = await page.request.post(api + path, { data })
    expect(r.ok()).toBeTruthy()
    return r.json()
  }
  await post('/auth/login', { name: 'admin', password })
  const state = async () => (await (await page.request.get(api + '/state')).json()) as State
  const name = '观测' + randomUUID().slice(0, 5)
  const { id } = await post('/sessions', { agentId: 'mia', name })
  const session = (snapshot: State) => snapshot.sessions.find((s) => s.id === id)!
  const send = (text: string) => post('/sessions/' + id + '/messages', { text })
  const view = async () => {
    await page.goto(root + '/studio#quality?tab=metrics')
    await page.getByLabel('搜索轮次').fill(name)
  }
  return { root, post, state, send, view, name, session }
}

test('多意图按历史计划顺序显示，父子能定位且各自链接到原执行任务', async ({ page }) => {
  const { root, post, state, send, view, name, session } = await workspace(page)
  const rules = (await state()).rules
  const parent = rules.find((r) => r.type === 'order.query')!
  const child = rules.find((r) => r.type === 'order.cancel')!
  await post('/rules', { ...child, parentId: parent.id })
  await send('帮我查一下昨天的订单，没发货就取消')
  await expect
    .poll(async () => (await state()).tasks.some((j) => j.status === 'waiting_approval'))
    .toBeTruthy()
  const snapshot = await state()
  const [a, b] = session(snapshot).intents
  expect(a).toMatchObject({ type: parent.type, rank: 1, priority: parent.priority })
  expect(b).toMatchObject({ type: child.type, rank: 2, parentIntentId: a.id, priority: child.priority })
  const task = snapshot.tasks.find((job) => job.intentId === b.id)!
  await post('/rules', { ...child, priority: child.priority + 1 })
  await view()
  await page.getByRole('button', { name: /多意图/ }).click()
  await expect(page.locator('.tm-item')).toHaveCount(1)
  await page.getByRole('button', { name: /^嵌套意图/ }).click()
  await page.locator('.tm-item').click()
  const dialog = page.getByRole('dialog')
  const nodes = dialog.locator('.tm-node')
  await expect(nodes.locator('.tm-rank')).toHaveText(['1', '2'])
  await expect(nodes.first()).toContainText(parent.type)
  await expect(nodes.last()).toContainText(child.type)
  await expect(nodes.last().locator('.tm-meta')).toContainText('优先级 ' + child.priority)
  await expect(nodes.first().locator('.tm-job')).toContainText('已完成')
  await expect(nodes.last().locator('.tm-job')).toContainText('待审批')
  await expect(dialog.locator('.tm-step').filter({ hasText: '分派任务' })).toContainText('order.query')
  await nodes
    .last()
    .getByRole('button', { name: /父意图 #1/ })
    .click()
  await expect(nodes.first()).toBeFocused()
  await nodes.last().locator('.tm-job').click()
  await expect(page).toHaveURL(root + '/studio#executions/' + task.id)
  await expect(page.locator('.op-detail')).toContainText('待审批')
  await page.goBack()
  await expect(nodes).toHaveCount(2)
  await page.setViewportSize({ width: 320, height: 680 })
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await expect(page.getByLabel('搜索轮次')).toHaveValue(name)
  await expect(page.getByRole('button', { name: /^嵌套意图/ })).toHaveAttribute('aria-pressed', 'true')
})

test('跨轮诉求从挂起到恢复可双向定位，手机英文可上下翻轮并返回原列表', async ({ page }) => {
  const { root, state, send, view, name, session } = await workspace(page)
  for (const text of ['帮我查物流', '营业时间', 'SC20260519']) await send(text)
  const [prior, insert, resume] = session(await state()).intents
  expect(insert.interruptedId).toBe(prior.id)
  expect(resume.resumesId).toBe(prior.id)
  await page.setViewportSize({ width: 320, height: 690 })
  await view()
  await page.getByRole('button', { name: /跨轮衔接/ }).click()
  await expect(page.locator('.tm-item')).toHaveCount(3)
  const dialog = page.getByRole('dialog')
  await page.locator('.tm-item').filter({ hasText: '营业时间' }).click()
  await dialog.getByRole('button', { name: /暂挂先前诉求/ }).click()
  await expect(dialog.locator('.tm-copy')).toHaveText('帮我查物流')
  await dialog.getByRole('button', { name: /在后续轮次恢复/ }).click()
  await expect(page).toHaveURL(root + '/studio#quality/' + resume.messageId + '?tab=metrics')
  await expect(dialog.locator('.tm-copy')).toHaveText('SC20260519')
  await dialog.getByRole('button', { name: /恢复先前诉求/ }).click()
  await dialog.getByRole('button', { name: /后续插入诉求/ }).click()
  await expect(dialog.locator('.tm-copy')).toHaveText('营业时间')
  await page.keyboard.press('Escape')
  await expect(page.getByLabel('搜索轮次')).toHaveValue(name)
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English' }).check()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: /Linked turns/ })).toHaveAttribute('aria-pressed', 'true')
  await page.locator('.tm-item').filter({ hasText: 'SC20260519' }).click()
  await expect(dialog.getByRole('heading', { name: /Planned intent order/ })).toBeVisible()
  await dialog.getByRole('button', { name: 'Previous turn' }).click()
  await expect(dialog.locator('.tm-copy')).toHaveText('营业时间')
  await dialog.getByRole('button', { name: 'Next turn' }).click()
  await expect(dialog.locator('.tm-copy')).toHaveText('SC20260519')
  await expect(dialog.getByRole('button', { name: 'Next turn' })).toBeDisabled()
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('原轮修正规则后复测由失败转通过，未重办或审批原任务', async ({ page }) => {
  const { state, session, send, view } = await workspace(page)
  await send('帮我查一下昨天的订单，没发货就取消')
  await expect
    .poll(async () => (await state()).tasks.some((j) => j.status === 'waiting_approval'))
    .toBeTruthy()
  const before = await state()
  const observed = ['order.cancel', 'order.query']
  expect(session(before).intents.map((i) => i.type)).toEqual(observed)
  await view()
  await page.locator('.tm-item').click()
  const turn = page.getByRole('dialog')
  const click = (name: string) => turn.getByRole('button', { name, exact: true }).click()
  await click('标记问题')
  await click('意图识别')
  await turn.getByRole('combobox', { name: '预期意图', exact: true }).selectOption('order.query')
  await turn.getByLabel('后续意图 2').selectOption('order.cancel')
  await turn.getByLabel('期望结果').fill('先查单，确认后再申请取消。')
  await click('收录并继续')
  await click('复测路由')
  await expect(turn.locator('.td-case')).toContainText('复测失败 · order.cancel → order.query')
  const original = page.url()
  await turn.locator('.tm-node').first().getByRole('button', { name: '查看意图规则' }).click()
  await turn.getByLabel('父意图', { exact: true }).selectOption('order.query')
  await click('保存意图')
  await expect(page).toHaveURL(original)
  await click('复测路由')
  await expect(turn.locator('.td-case')).toContainText('复测通过 · order.query → order.cancel')
  const after = await state()
  expect(session(after).intents).toEqual(session(before).intents)
  expect(after.tasks).toEqual(before.tasks)
  expect(after.orders).toEqual(before.orders)
  expect(after.badCases?.find((c) => c.sessionId === session(before).id)).toMatchObject({
    observed: observed.join(' → '),
    actual: 'order.query → order.cancel',
    passed: true,
  })
})
