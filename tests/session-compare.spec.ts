import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { Session, State } from '../shared'

async function workspace(page: Page) {
  const slug = 'compare-' + randomUUID().slice(0, 8)
  const root = '/t/' + slug
  const password = randomUUID()
  const created = await page.request.post('/api/tenants', {
    data: { slug, name: '多会话对比测试', password },
  })
  expect(created.ok()).toBeTruthy()
  const api = root + '/api'
  async function post(path: string, data: object) {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  await post('/auth/login', { name: 'admin', password })
  const state = async (): Promise<State> => {
    const response = await page.request.get(api + '/state')
    expect(response.ok()).toBeTruthy()
    return response.json()
  }
  // The same first turn, different second turns, and one longer conversation.
  // A real message after takeover provides a non-zero unread count to protect.
  const spare: Session = await post('/sessions', { agentId: 'mia', name: '陈川' })
  await post('/sessions/' + spare.id + '/messages', { text: '你好' })
  const ids: string[] = []
  for (const [name, text] of [
    ['江晨', '查物流'],
    ['方南', '营业时间'],
    ['何宁', '查订单'],
    ['温青', '售后政策'],
  ]) {
    const { id } = await post('/sessions', { agentId: 'mia', name })
    ids.push(id)
    const path = '/sessions/' + id + '/messages'
    await post(path, { text: '你好' })
    await post(path, { text })
  }
  const last = '/sessions/' + ids[3]
  await post(last + '/takeover', {})
  await post(last + '/messages', { role: 'user', text: '能否预约周末上门取件' })
  await post(last + '/messages', { text: '可以预约周六上午。' })
  const snapshot = await state()
  const sessions = ids.map((id) => snapshot.sessions.find((s) => s.id === id)!)
  expect(sessions[3].unread).toBe(1)
  const studio = root + '/studio'
  const link = (...keys: string[]) =>
    studio + '#sessions' + (keys.length ? '/' + encodeURIComponent(keys.join(',')) : '') + '?tab=compare'
  const panel = page.locator('.scmp-page')
  const cols = panel.locator('.scmp-col')
  const turns = panel.locator('.scmp-turn')
  async function columns(...items: Session[]) {
    await expect(panel.getByRole('heading', { level: 1, name: '会话对比' })).toBeVisible()
    await expect(cols).toHaveCount(items.length)
    await expect(cols).toContainText(items.map((item) => item.name))
  }
  return { studio, ids, sessions, spare, state, post, link, panel, cols, turns, columns }
}

test('从当前会话选择对比，搜索保留已选项，扩至四列后切换基准、移除并打开原会话', async ({ page }) => {
  const { studio, sessions, spare, link, panel, cols, columns } = await workspace(page)
  const [a, b, c, d] = sessions
  await page.goto(studio + '#sessions/' + a.id)
  await page.getByRole('button', { name: '对比会话', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '选择对比会话' })
  const search = dialog.getByLabel('搜索对比会话')
  const checkbox = (s: Session) => dialog.getByRole('checkbox', { name: new RegExp(s.name) })
  const start = dialog.getByRole('button', { name: '开始对比', exact: true })
  await expect(checkbox(a)).toBeChecked()
  await expect(start).toBeDisabled()
  await search.fill(b.name)
  await expect(checkbox(c)).not.toBeVisible()
  await checkbox(b).check()
  await start.click()
  await expect(page).toHaveURL(link(a.id, b.id))
  await columns(a, b)
  await panel.getByRole('button', { name: '全部展开', exact: true }).click()
  const questions = panel.locator('.scmp-turn').nth(1).locator('.scmp-ask')
  await expect(questions.locator('mark[data-diff=before]')).toHaveText('查物流')
  await expect(questions.locator('mark[data-diff=after]')).toHaveText('营业时间')
  await expect(panel.locator('.scmp-turn').first().locator('.scmp-ask mark')).toHaveCount(0)
  await panel.getByRole('button', { name: '选择会话' }).click()
  await expect(checkbox(a)).toBeChecked()
  await expect(checkbox(b)).toBeChecked()
  await checkbox(d).check()
  await checkbox(c).check()
  await expect(checkbox(spare)).toBeDisabled()
  await start.click()
  await expect(page).toHaveURL(link(a.id, b.id, d.id, c.id))
  await columns(a, b, d, c)
  await cols.last().getByRole('button', { name: '设为基准' }).click()
  await expect(cols.first()).toContainText(c.name)
  await cols.filter({ hasText: b.name }).getByRole('button', { name: '移除会话' }).click()
  await expect(cols).toHaveCount(3)
  await expect(cols.filter({ hasText: b.name })).toHaveCount(0)
  await cols.filter({ hasText: a.name }).getByRole('button', { name: '打开原会话' }).click()
  await expect(page).toHaveURL(studio + '#sessions/' + a.id)
  await expect(page.locator('.transcript')).toContainText('查物流')
  await page.setViewportSize({ width: 390, height: 700 })
  await page.locator('.conversation-head .back-btn').click()
  await expect(page).toHaveURL(link(c.id, a.id, d.id))
  await columns(c, a, d)
})

test('深链刷新保持会话顺序，按轮次展开、差异筛选、搜索和下钻返回均不改变未读', async ({ page }) => {
  const { sessions, link, panel, turns, columns, state, studio } = await workspace(page)
  const [a, b, , d] = sessions
  const address = link(b.id, a.id, d.id)
  const reads: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/read')) reads.push(request.url())
  })
  await page.goto(address)
  await columns(b, a, d)
  await page.reload()
  await columns(b, a, d)
  await expect(turns).toHaveCount(3)
  const toggle = (name: string) => panel.getByRole('button', { name, exact: true }).click()
  const details = panel.getByRole('button', { name: '查看轮次' })
  await toggle('全部展开')
  await expect(details).toHaveCount(7)
  await expect(turns.nth(1).locator('.scmp-cell').first()).toContainText('营业时间')
  await expect(turns.last()).toContainText('可以预约周六上午。')
  await toggle('全部收起')
  await expect(details).toHaveCount(0)
  await expect(turns).toHaveCount(3)
  const changed = panel.getByRole('checkbox', { name: '只看差异' })
  await changed.check()
  await expect(turns).toHaveCount(2)
  await toggle('全部展开')
  const query = panel.getByLabel('搜索对比内容')
  await query.fill('周末上门')
  await expect(turns).toHaveCount(1)
  const target = turns.locator('.scmp-cell').filter({ hasText: '周末上门' })
  const open = target.getByRole('button', { name: '查看轮次' })
  await open.click()
  const original = d.messages.filter((m) => m.role === 'user').at(-1)!
  await expect(page).toHaveURL(studio + '#quality/' + original.id + '?tab=metrics')
  await expect(page.getByRole('dialog').locator('.tm-copy')).toHaveText(original.text)
  await page.keyboard.press('Escape')
  await expect(page).toHaveURL(address)
  await expect(query).toHaveValue('周末上门')
  await expect(changed).toBeChecked()
  await expect(open).toBeInViewport()
  await expect(target).toContainText('可以预约周六上午。')
  expect((await state()).sessions.find((s) => s.id === d.id)?.unread).toBe(1)
  expect(reads).toEqual([])
})

test('默认最近两条，混合链接去重并忽略无效编号，窄屏可在局部滚动区操作第四列', async ({ page }) => {
  const { sessions, ids, link, panel, cols, columns } = await workspace(page)
  const [a, b, c, d] = sessions
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto(link())
  await columns(d, c)
  await page.goto(link(c.id, c.id, 'SC-MISSING', a.id, b.id))
  await columns(c, a, b)
  await page.goto(link(...ids))
  await columns(a, b, c, d)
  const overflow = () =>
    panel.evaluate((el) =>
      Math.max(el.scrollWidth - el.clientWidth, document.documentElement.scrollWidth - window.innerWidth),
    )
  expect(await overflow()).toBeLessThanOrEqual(1)
  const last = cols.last().getByRole('button', { name: '设为基准' })
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport()
  await last.click()
  await expect(cols.first()).toContainText(d.name)
  expect(await overflow()).toBeLessThanOrEqual(1)
})

test('从轮次进入对比，按原话筛选并查看耗时，实时更新保留列顺序并对齐新消息', async ({ page }) => {
  const { studio, sessions, post, link, panel, turns, columns } = await workspace(page)
  const [a, b] = sessions
  const question = b.messages.find((m) => m.role === 'user' && m.text === '营业时间')!
  await page.goto(studio + '#quality/' + question.id + '?tab=metrics')
  const detail = page.getByRole('dialog')
  await expect(detail.locator('.tm-copy')).toHaveText(question.text)
  await detail.getByRole('button', { name: '对比会话' }).click()
  const picker = page.getByRole('dialog', { name: '选择对比会话' })
  await expect(picker.getByRole('checkbox', { name: new RegExp(b.name) })).toBeChecked()
  await picker.getByRole('checkbox', { name: new RegExp(a.name) }).check()
  await picker.getByRole('button', { name: '开始对比' }).click()
  await expect(page).toHaveURL(link(b.id, a.id))
  await columns(b, a)
  await expect(turns).toHaveCount(2)
  const alignment = panel.getByRole('combobox', { name: '对齐方式' })
  await alignment.selectOption({ label: '按原话对齐' })
  await expect(turns).toHaveCount(3)
  await expect(turns.first().locator('.scmp-ask')).toHaveText(['你好', '你好'])
  const changed = panel.getByRole('checkbox', { name: '只看差异' })
  await changed.check()
  await expect(turns).toHaveCount(2)
  const search = panel.getByLabel('搜索对比内容')
  await search.fill(question.text)
  await expect(turns).toHaveCount(1)
  await expect(turns.locator('.scmp-cell').last()).toHaveText('无对应轮次')
  await panel.getByRole('button', { name: '展开耗时' }).click()
  const speeds = turns.locator('.scmp-speed')
  await expect(speeds).toHaveCount(1)
  await expect(speeds).toContainText('回复耗时')
  await expect(speeds).not.toContainText('较基准')

  // Wait for the new session to reach the picker over SSE before sending the next update.
  const incoming: Session = await post('/sessions', { name: '赵河', agentId: 'mia' })
  await panel.getByRole('button', { name: '选择会话' }).click()
  await expect(picker.getByRole('checkbox', { name: new RegExp(incoming.name) })).toBeVisible()
  await page.keyboard.press('Escape')
  await columns(b, a)
  await expect(changed).toBeChecked()
  await changed.uncheck()
  await post('/sessions/' + a.id + '/messages', { text: question.text })
  await expect(turns.locator('.scmp-ask')).toHaveText([question.text, question.text])
  await expect(turns.locator('.scmp-cell > .scmp-meta > b')).toHaveText(['轮次 2', '轮次 3'])
  await expect(speeds).toHaveCount(2)
  await expect(speeds.last()).toContainText('较基准')
  await expect(search).toHaveValue(question.text)
  await expect(alignment).toHaveValue('input')
  await expect(page).toHaveURL(link(b.id, a.id))
  await columns(b, a)
})
