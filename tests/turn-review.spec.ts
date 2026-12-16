import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { Message, State } from '../shared'

// A separate tenant per scenario means neither sample reviews nor a previous
// case with the same customer wording can change this queue.
async function queue(page: Page, count: number) {
  const tag = randomUUID().slice(0, 8)
  const slug = 'review-' + tag
  const root = '/t/' + slug
  const password = randomUUID()
  const created = await page.request.post('/api/tenants', {
    data: { slug, name: '轮次复核测试', password },
  })
  expect(created.ok()).toBeTruthy()
  const post = async (path: string, data: unknown) => {
    const response = await page.request.post(root + '/api' + path, { data })
    expect(response.ok()).toBeTruthy()
    return response.json()
  }
  await post('/auth/login', { name: 'admin', password })
  const state = async (): Promise<State> => (await page.request.get(root + '/api/state')).json()
  const create = (channel: 'chat' | 'webhook') => post('/sessions', { agentId: 'mia', channel })
  const { id } = await create('chat')
  const alternate = await create('webhook')
  const send = (session: string, text: string) => post('/sessions/' + session + '/messages', { text })
  const key = '复核批次' + tag
  for (const label of ['甲', '乙', '丙', '丁'].slice(0, count)) {
    await send(id, key + label + ' 营业时间')
    // Interleave messages that differ in just one filter dimension.
    await send(id, '批次外' + label + ' 退货时间')
    await send(alternate.id, key + label + ' 售后咨询')
  }
  const session = (snapshot: State) => snapshot.sessions.find((s) => s.id === id)!
  const turns = session(await state())
    .messages.filter((m) => m.role === 'user' && m.text.startsWith(key))
    .reverse()
  expect(turns).toHaveLength(count)
  const reviews = async () => session(await state()).turnReviews || {}
  const issues = async () => (await state()).badCases?.filter((c) => c.sessionId === id) || []
  const url = root + '/studio#quality'
  const search = page.getByLabel('搜索轮次')
  const channel = page.getByLabel('筛选渠道')
  const tab = (label: string) =>
    page.locator('.tm-tabs').getByRole('button', { name: new RegExp('^' + label) })
  const rows = page.locator('.tm-item')
  const dialog = page.getByRole('dialog')
  const action = (name: string) => dialog.getByRole('button', { name, exact: true })
  async function current(turn: Message) {
    await expect(dialog.locator('.tm-copy')).toHaveText(turn.text)
    await expect(page).toHaveURL(url + '/' + turn.id + '?tab=metrics')
  }
  async function close(label: string, size: number) {
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(page).toHaveURL(url + '?tab=metrics')
    await expect(search).toHaveValue(key)
    await expect(channel).toHaveValue('chat')
    await expect(tab(label)).toHaveAttribute('aria-pressed', 'true')
    await expect(rows).toHaveCount(size)
  }
  await page.goto(url + '?tab=metrics')
  await search.fill(key)
  await channel.selectOption('chat')
  await tab('未复核').click()
  await expect(rows).toHaveCount(count)
  for (const [index, turn] of turns.entries()) await expect(rows.nth(index)).toContainText(turn.text)
  return { id, url, turns, reviews, issues, tab, rows, dialog, action, current, close }
}

test('从中段通过，按筛选顺序前进并回绕，最后一轮停留；通过和撤销在刷新后可核验', async ({ page }) => {
  const {
    turns: [first, middle, last],
    reviews,
    issues,
    tab,
    rows,
    action,
    current,
    close,
  } = await queue(page, 3)
  await rows.nth(1).click()
  await current(middle)
  const pass = action('通过并继续')
  await pass.click()
  await current(last)
  await pass.click()
  await current(first)
  await pass.click()
  await expect(action('撤销通过')).toBeVisible()
  await current(first)
  const stamp = { at: expect.any(Number), by: 'admin' }
  expect(await reviews()).toEqual({ [first.id]: stamp, [middle.id]: stamp, [last.id]: stamp })
  expect(await issues()).toHaveLength(0)
  await close('未复核', 0)
  await tab('已通过').click()
  await expect(rows).toHaveCount(3)
  await rows.filter({ hasText: middle.text }).click()
  await current(middle)
  await page.reload()
  await current(middle)
  await action('撤销通过').click()
  await expect(pass).toBeVisible()
  await current(middle)
  await page.reload()
  await current(middle)
  await expect(pass).toBeVisible()
  expect(await reviews()).toEqual({ [first.id]: stamp, [last.id]: stamp })
})

test('320px 内联归因、连续收录与查看 Badcase，保留原话、来源和多行期望', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 })
  const {
    id,
    url,
    turns: [first, last],
    issues,
    reviews,
    tab,
    rows,
    dialog,
    action,
    current,
    close,
  } = await queue(page, 2)
  const width = async () =>
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await rows.first().click()
  const expected = dialog.getByLabel('期望结果')
  const texts = ['要说明工作日营业时段。\n同时列出节假日安排。', '需要明确线上客服和门店各自的服务时间。']
  for (const [index, turn] of [first, last].entries()) {
    await current(turn)
    await action('标记问题').click()
    await action('知识缺口').click()
    await expect(action('知识缺口')).toHaveAttribute('aria-pressed', 'true')
    await action('回复质量').click()
    await expect(expected).toHaveValue('')
    await expected.fill(texts[index])
    if (index === 0) {
      await action('返回详情').click()
      await current(turn)
      await action('标记问题').click()
      await expect(expected).toHaveValue(texts[index])
      await expect(action('回复质量')).toHaveAttribute('aria-pressed', 'true')
    }
    await width()
    await expect(action('收录并继续')).toBeInViewport({ ratio: 0.95 })
    await action('收录并继续').click()
  }
  await expect(action('查看 Badcase')).toBeVisible()
  await current(last)
  await width()
  await expect(action('查看 Badcase')).toBeInViewport({ ratio: 0.95 })
  const saved = await issues()
  expect(saved).toHaveLength(2)
  expect(await reviews()).toEqual({})
  for (const [index, turn] of [first, last].entries()) {
    expect(saved.find((c) => c.messageId === turn.id)).toMatchObject({
      sessionId: id,
      text: turn.text,
      cause: 'answer',
      outcome: texts[index],
    })
  }
  await close('未复核', 0)
  await tab('已收录').click()
  await expect(rows).toHaveCount(2)
  await rows.filter({ hasText: first.text }).click()
  await current(first)
  await page.reload()
  await current(first)
  await action('查看 Badcase').click()
  await expect(page).toHaveURL(url + '/' + saved.find((c) => c.messageId === first.id)!.id + '?tab=cases')
  await expect(dialog.locator('.bc-origin')).toContainText(first.text)
  await expect(expected).toHaveValue(texts[0])
  await page.goBack()
  await current(first)
  await expect(action('查看 Badcase')).toBeVisible()
  expect(await issues()).toHaveLength(2)
})

test('全部轮次中跳过已复核和已收录的轮次，保存失败时保留当前轮且允许手动重试', async ({ page }) => {
  const {
    turns: [first, second, third, last],
    reviews,
    tab,
    rows,
    dialog,
    action,
    current,
    close,
  } = await queue(page, 4)
  await tab('全部轮次').click()
  await rows.nth(1).click()
  await current(second)
  await action('通过并继续').click()
  await current(third)
  await action('标记问题').click()
  await action('回复质量').click()
  await dialog.getByLabel('期望结果').fill('期望给出准确的在线服务时间')
  await action('收录并继续').click()
  await current(last)
  await close('全部轮次', 4)
  await rows.first().click()
  await current(first)
  const pass = action('通过并继续')
  await page.route(
    '**/api/quality/review',
    (route) => route.fulfill({ status: 503, json: { error: '复核服务暂不可用' } }),
    { times: 1 },
  )
  await pass.click()
  await expect(page.getByText('复核服务暂不可用')).toBeVisible()
  await current(first)
  await expect(pass).toBeEnabled()
  expect(Object.keys(await reviews())).toEqual([second.id])
  await pass.click()
  await current(last)
  await close('全部轮次', 4)
  await tab('未复核').click()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText(last.text)
})

test('回看上一条可复测路由，核对案例后携带原话进入话术调优并回到原轮', async ({ page }) => {
  const {
    url,
    turns: [first, next],
    issues,
    rows,
    dialog,
    action,
    current,
    close,
  } = await queue(page, 2)
  await rows.first().click()
  await current(first)
  await action('标记问题').click()
  await action('意图识别').click()
  // The seeded business-hours rule resolves to knowledge.query. Make the
  // expected intent deliberately different to verify a real failed retest.
  await dialog.getByLabel('预期意图').selectOption('order.query')
  await dialog.getByLabel('期望结果').fill('核实营业时间问题是否被误分到订单查询')
  await action('收录并继续').click()
  await current(next)
  await action('回看上一条').click()
  await current(first)
  const [initial] = await issues()
  expect(initial).toMatchObject({ messageId: first.id, text: first.text, expected: 'order.query' })
  expect(initial.at).toBeUndefined()
  await action('复测路由').click()
  await expect(dialog.locator('.td-case')).toContainText('复测失败 · knowledge.query')
  const saved = await issues()
  expect(saved).toHaveLength(1)
  expect(saved[0]).toMatchObject({
    id: initial.id,
    actual: 'knowledge.query',
    passed: false,
    at: expect.any(Number),
  })
  await action('查看 Badcase').click()
  await expect(page).toHaveURL(url + '/' + initial.id + '?tab=cases')
  await expect(dialog.locator('.bc-origin')).toContainText(first.text)
  await expect(dialog.locator('.bc-result')).toContainText('复测失败')
  await page.keyboard.press('Escape')
  await current(first)
  let modelRequests = 0
  await page.route('**/api/quality/prompts/*/preview', (route) => {
    if (!route.request().postDataJSON()?.model) return route.continue()
    modelRequests++
    return route.abort()
  })
  await action('调优话术').click()
  await expect(page).toHaveURL(url + '/mia?tab=scripts')
  await page.getByRole('button', { name: '模型对比', exact: true }).click()
  await expect(page.getByLabel('客户问题')).toHaveValue(first.text)
  await page.goBack()
  await current(first)
  expect(modelRequests).toBe(0)
  await expect(dialog.locator('.td-case')).toContainText('复测失败 · knowledge.query')
  await close('未复核', 1)
  await expect(rows).toContainText(next.text)
})

test('键盘跳过、标记和通过，编辑时字母和方向键仅影响草稿', async ({ page }) => {
  const {
    turns: [first, second],
    rows,
    dialog,
    current,
    reviews,
    issues,
    action,
  } = await queue(page, 2)
  await rows.first().click()
  await current(first)
  await page.keyboard.press('s')
  await current(second)
  expect(await reviews()).toEqual({})
  await page.keyboard.press('f')
  const goal = dialog.getByLabel('期望结果')
  await expect(goal).toBeFocused()
  await page.keyboard.type('fs')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.type('a')
  await expect(goal).toHaveValue('fas')
  await current(second)
  await page.keyboard.press('Meta+Enter')
  await current(first)
  expect(await issues()).toMatchObject([{ messageId: second.id, outcome: 'fas' }])
  await page.keyboard.press('Control+Enter')
  await expect(action('撤销通过')).toBeVisible()
  await current(first)
  expect(Object.keys(await reviews())).toEqual([first.id])
})
