import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { Mission, ReviewerReport } from '../challenges'
import type { State } from '../shared'

async function prepare(page: Page) {
  const slug = 'labels-' + randomUUID().slice(0, 8),
    password = randomUUID()
  const root = '/t/' + slug
  expect(
    (await page.request.post('/api/tenants', { data: { name: '复核专组', slug, password } })).ok(),
  ).toBeTruthy()
  const post = async (path: string, data: object, tab = page) => {
    const response = await tab.request.post(root + '/api/' + path, { data })
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  const me = (await post('auth/login', { name: 'admin', password })).user.id
  const a = await post('auth/users', { name: '审核甲', role: 'agent', password })
  const b = await post('auth/users', { name: '复核乙', role: 'operator', password })
  const { id } = await post('sessions', { name: '朱玲', agentId: 'mia' })
  for (const text of ['发票怎么开', '营业时间', '帮我查订单', '运费', '转人工'])
    await post('sessions/' + id + '/messages', { text })
  const state: State = await (await page.request.get(root + '/api/state')).json()
  const turns = state.sessions
    .find((s) => s.id === id)!
    .messages.filter((m) => m.role === 'user')
    .map((m) => ({ sessionId: id, messageId: m.id }))
  const create = (title: string, assignees: string[], start: number, end: number): Promise<Mission> =>
    post('challenges', {
      requestId: randomUUID(),
      title,
      assignees,
      copies: assignees.length,
      turns: turns.slice(start, end),
    })
  return { root, post, create, me, a, b, password }
}
test('按员工统计有效答题和独立裁决，未揭盲的票不显示，名单下钻经返回恢复，坐席只能查本人', async ({
  page,
  browser,
  baseURL,
}) => {
  const { root, post, create, me, a, b, password } = await prepare(page)
  const duo = await create('双人归因复核', [a.id, b.id], 0, 3)
  const one = await create('补充复核', [a.id], 3, 5)
  const c1 = await browser.newContext({ baseURL }),
    c2 = await browser.newContext({ baseURL })
  try {
    const desk = await c1.newPage(),
      ops = await c2.newPage()
    await post('auth/login', { name: a.name, password }, desk)
    await post('auth/login', { name: b.name, password }, ops)
    const path = 'challenges/' + duo.id
    const [t, u, v] = duo.items.map((i) => i.id)
    await post(path + '/vote', { itemId: t, verdict: 'fail', issue: 'answer', activeMs: 2000 }, desk)
    await post(path + '/vote', { itemId: t, verdict: 'fail', issue: 'action', activeMs: 2800 }, ops)
    await post(path + '/resolve', { itemId: t, verdict: 'fail', issue: 'answer' })
    await post(path + '/vote', { itemId: u, verdict: 'pass', activeMs: 1000 }, desk)
    await post(path + '/vote', { itemId: u, verdict: 'pass' }, ops)
    await post(path + '/vote', { itemId: v, verdict: 'unsure' }, ops)
    await post('challenges/' + one.id + '/vote', { itemId: one.items[0].id, verdict: 'pass' }, desk)
    await post('challenges/' + one.id + '/close', {})
    const url = root + '/studio#quality?tab=annotations'
    await page.goto(url)
    const row = page.locator('button.an-row')
    await expect(row).toHaveCount(2)
    await expect(row.filter({ hasText: a.name })).toContainText(a.name)
    await expect(row.filter({ hasText: a.name })).toContainText('1.5 s')
    await expect(row.filter({ hasText: a.name })).toContainText('50%')
    await expect(row.filter({ hasText: b.name }).locator('.an-split')).toHaveText('1 / 1 / 0 / 1')
    await page.getByLabel('分发时间').selectOption('7')
    await page.getByLabel('搜索标注员', { exact: true }).fill('审核甲')
    await expect(row).toHaveCount(1)
    await row.click()
    const d = page.getByRole('dialog', { name: '标注明细' })
    const metric = (name: string) =>
      d
        .locator('dl>div')
        .filter({ has: page.getByText(name, { exact: true }) })
        .locator('dd')
    await expect(metric('独立裁决采纳')).toHaveText('1 / 1')
    await expect(metric('终止未交')).toHaveText('1')
    await expect(metric('单人已交')).toHaveText('1')
    await d.getByRole('button', { name: /双人归因复核/ }).click()
    await expect(page.locator('.ch-people [aria-pressed=true]')).toContainText('审核甲')
    await page.goBack()
    await expect(d).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByLabel('分发时间')).toHaveValue('7')
    await expect(row).toHaveCount(1)
    const [csv] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '导出统计' }).click(),
    ])
    const lines: string[] = []
    for await (const part of await csv.createReadStream()) lines.push(part.toString())
    expect(lines.join('')).toContain('审核甲')
    expect(lines.join('')).not.toContain('复核乙')
    await page.getByLabel('筛选挑战').selectOption(one.id)
    await expect(row).toContainText('1 / 1')
    await page.setViewportSize({ width: 320, height: 568 })
    await page.getByText('租户标注用量', { exact: false }).first().click()
    expect(await page.locator('.an-page').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy()
    await desk.goto(root + '/studio#quality?tab=challenges')
    await desk.getByRole('button', { name: '我的统计' }).click()
    await expect(desk.locator('.an-breakdown')).toContainText('1 / 1')
    await expect(desk.locator('.an-page')).not.toContainText('复核乙')
    await expect(desk.getByRole('button', { name: '导出统计' })).toHaveCount(0)
    expect((await desk.request.get(root + '/api/challenges/stats?reviewerId=' + me)).status()).toBe(403)
  } finally {
    await c1.close()
    await c2.close()
  }
})

test('连续标注支持键盘跳回、两键归因和下一组；每位评审每题只计一次', async ({ page }) => {
  const { root, create, me } = await prepare(page)
  const second = await create('第二组', [me], 3, 4)
  const first = await create('第一组', [me], 0, 3)
  await page.goto(root + '/studio#quality/' + first.id + '?tab=challenges')
  await page.getByRole('button', { name: /开始挑战/ }).click()
  const d = page.getByRole('dialog', { name: '评测挑战' })
  await expect(d).toContainText('题目 01')
  await page.keyboard.press('s')
  await expect(d).toContainText('题目 02')
  await page.keyboard.press('c')
  await expect(d.locator('details.chp-before')).toHaveAttribute('open', '')
  await page.keyboard.press('r')
  await expect(d).toContainText('题目 01')
  await page.keyboard.press('2')
  await page.keyboard.press('1')
  await expect(d).toContainText('题目 02')
  await page.keyboard.press('1')
  await expect(d).toContainText('题目 03')
  await page.keyboard.press('1')
  await d.getByRole('button', { name: '下一组' }).click()
  await expect(page).toHaveURL(root + '/studio#quality/' + second.id + '?tab=challenges')
  await expect(d).toContainText('题目 01')
  const stats: ReviewerReport = await (await page.request.get(root + '/api/challenges/stats')).json()
  expect(stats.reviewers[0]).toMatchObject({
    submitted: 3,
    assigned: 4,
    pass: 2,
    fail: 1,
    pending: 1,
    points: 30,
    timed: 3,
  })
  const result: Mission = await (await page.request.get(root + '/api/challenges/' + first.id)).json()
  expect(result.items[0].votes[0].issue).toBe('intent')
})
