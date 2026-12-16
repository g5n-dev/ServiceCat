import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { Mission } from '../challenges'
import type { State } from '../shared'

test('同一漏识别从三列分发，双人独立作答、回访跳题、分歧裁决和 Badcase 人工收录', async ({
  page,
  browser,
  baseURL,
}) => {
  const password = randomUUID()
  const slug = 'duo-' + password.slice(0, 8)
  const root = '/t/' + slug
  expect(
    (await page.request.post('/api/tenants', { data: { slug, name: '盲评质检', password } })).ok(),
  ).toBeTruthy()
  async function post(actor: Page, path: string, data: object) {
    const r = await actor.request.post(root + '/api/' + path, { data })
    expect(r.ok(), path).toBeTruthy()
    return r.json()
  }
  await post(page, 'auth/login', { name: 'admin', password })
  const agent = await post(page, 'auth/users', { name: '评测员小周', role: 'agent', password })
  const ids: string[] = []
  for (const name of ['陈宇', '林云', '陈星']) {
    const s = await post(page, 'sessions', { name, agentId: 'mia' })
    ids.push(s.id)
    await post(page, 'sessions/' + s.id + '/messages', { text: '发票怎么开' })
  }
  const url = root + '/studio#sessions/' + encodeURIComponent(ids.join(',')) + '?tab=compare'
  await page.goto(url)
  await page.getByRole('checkbox', { name: '需关注', exact: true }).check()
  await page.getByRole('button', { name: '分发评测', exact: true }).click()
  const modal = page.getByRole('dialog')
  await modal.getByLabel('挑战名称').fill('发票专项盲评')
  await modal.getByRole('button', { name: '双人盲评' }).click()
  const assign = modal.getByRole('button', { name: '确认分发' })
  await modal.getByRole('checkbox', { name: /admin/ }).check()
  await expect(assign).toBeDisabled()
  await modal.getByRole('checkbox', { name: /评测员小周/ }).check()
  const created = page.waitForResponse(
    (r) => r.url().endsWith('/challenges') && r.request().method() === 'POST',
  )
  await assign.click()
  const m: Mission = await (await created).json()
  expect(m.items).toHaveLength(3)
  expect(m.items.every((i) => i.assigned.includes(agent.id))).toBeTruthy()
  const link = root + '/studio#quality/' + m.id + '?tab=challenges'
  await expect(page).toHaveURL(link)
  const context = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
    viewport: { width: 320, height: 568 },
  })
  try {
    const desk = await context.newPage()
    await post(desk, 'auth/login', { name: agent.name, password })
    await desk.goto(root + '/studio#quality?tab=challenges')
    await desk.getByRole('button', { name: '开始挑战' }).click()
    const play = desk.getByRole('dialog', { name: '评测挑战' })
    await expect(play).toContainText('题目 01')
    await desk.keyboard.press('s')
    await expect(play).toContainText('题目 02')
    await desk.keyboard.press('1')
    await expect(play).toContainText('题目 03')
    await desk.keyboard.press('1')
    await expect(play).toContainText('上次跳过')
    await desk.keyboard.press('2')
    await play.getByRole('button', { name: '意图错误' }).click()
    await play.getByLabel('补充说明').fill('没有识别发票诉求')
    await desk.keyboard.press('Control+Enter')
    await expect(play.getByRole('heading', { name: '挑战完成' })).toBeVisible()
    await play.getByRole('button', { name: '查看结果' }).click()
    const snapshot = async (): Promise<Mission> =>
      (await page.request.get(root + '/api/challenges/' + m.id)).json()
    expect((await snapshot()).items.every((i) => !i.votes.length && !i.result)).toBeTruthy()
    await page.getByRole('button', { name: /开始挑战/ }).click()
    await expect(modal).toContainText('题目 01')
    await page.keyboard.press('1')
    await expect(modal).toContainText('题目 02')
    await modal.getByRole('button', { name: '退出挑战' }).click()
    await page.reload()
    await page.getByRole('button', { name: /继续挑战/ }).click()
    await expect(modal).toContainText('题目 02')
    await page.keyboard.press('1')
    await expect(modal).toContainText('题目 03')
    await page.keyboard.press('1')
    await modal.getByRole('button', { name: '查看结果' }).click()
    await page.getByRole('button', { name: '裁决', exact: true }).click()
    await expect(modal).toContainText('没有识别发票诉求')
    await modal.getByLabel('裁决说明').fill('应该识别开票')
    await modal.getByRole('combobox').selectOption('intent')
    await modal.getByRole('button', { name: '判为有问题' }).click()
    await expect(modal).toHaveCount(0)
    const result = await snapshot()
    expect([result.points, result.failed, result.decided, result.disputed]).toEqual([20, 1, 3, 0])
    await expect(desk.locator('.ch-stats')).toContainText('30')
    await expect(desk.locator('.ch-page')).not.toContainText('应该识别开票')
    await page.getByRole('button', { name: '收录 Badcase' }).click()
    await expect(modal.getByLabel('处理备注')).toHaveValue(/没有识别发票诉求.*\n.*应该识别开票/s)
    await modal.getByRole('combobox', { name: '预期意图' }).selectOption('knowledge.query')
    await modal.getByRole('button', { name: '确认收录' }).click()
    await expect(modal).toContainText('案例详情')
    const state: State = await (await page.request.get(root + '/api/state')).json()
    expect(state.badCases?.[0]).toMatchObject({ sessionId: ids[0], cause: 'intent' })
    await page.keyboard.press('Escape')
    await expect(page).toHaveURL(link)
    await expect(page.getByRole('button', { name: '查看案例' })).toBeVisible()
  } finally {
    await context.close()
  }
})

test('窄屏从轮次观测只分发匹配项，核对上文，待复核经裁决不奖励积分', async ({ page }) => {
  const slug = 'solo-' + randomUUID().slice(0, 8)
  const password = randomUUID()
  const root = '/t/' + slug
  expect(
    (await page.request.post('/api/tenants', { data: { slug, name: '个人复核', password } })).ok(),
  ).toBeTruthy()
  const post = async (path: string, data: object) => {
    const r = await page.request.post(root + '/api/' + path, { data })
    expect(r.ok()).toBeTruthy()
    return r.json()
  }
  await post('auth/login', { name: 'admin', password })
  const s = await post('sessions', { name: '方文', agentId: 'mia' })
  for (const text of ['想查物流', 'SC20260519', '发票怎么开'])
    await post('sessions/' + s.id + '/messages', { text })
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto(root + '/studio#quality?tab=metrics')
  await page.getByRole('button', { name: '分发评测', exact: true }).click()
  const d = page.getByRole('dialog')
  await d.getByLabel('搜索轮次').fill('SC20260519')
  await expect(d.getByText('筛选外已选 2')).toBeVisible()
  await d.getByRole('button', { name: '仅选匹配项' }).click()
  await d.getByRole('button', { name: '双人盲评' }).click()
  const add = d.getByRole('link', { name: '添加员工' })
  await expect(add).toHaveAttribute('href', root + '/studio#settings')
  await expect(d.getByRole('button', { name: '确认分发' })).toBeDisabled()
  const [settings] = await Promise.all([page.context().waitForEvent('page'), add.click()])
  await expect(settings.getByRole('button', { name: '新建账户' })).toBeVisible()
  await post('auth/users', { name: '待选坐席', role: 'agent', password: randomUUID() })
  await settings.close()
  await d.getByRole('button', { name: '更新名单' }).click()
  await expect(d.getByRole('checkbox', { name: /待选坐席/ })).toBeVisible()
  await expect(d.getByLabel('搜索轮次')).toHaveValue('SC20260519')
  await d.getByRole('button', { name: '单人评测' }).click()
  expect(await d.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy()
  await d.getByRole('button', { name: '确认分发' }).click()
  const rows = page.locator('.ch-item')
  await expect(rows).toHaveCount(1)
  await page.getByRole('button', { name: /开始挑战/ }).click()
  await d.getByText('查看上文').click()
  await expect(d.locator('details')).toContainText('想查物流')
  await expect(d.locator('details')).not.toContainText('发票怎么开')
  await page.keyboard.press('3')
  await d.getByRole('button', { name: '查看结果' }).click()
  await page.getByRole('button', { name: '裁决', exact: true }).click()
  await d.getByRole('button', { name: '判为通过' }).click()
  await expect(page.locator('.ch-page .page-head')).toContainText('已完成')
  await expect(page.locator('.ch-stats>div').nth(1).locator('b')).toHaveText('0')
  await expect(rows).toContainText('通过')
})
