import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

async function prepare(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  async function post(path: string, data: object, actor = page) {
    const response = await actor.request.post(api + path, { data })
    expect(response.ok(), path + ' · ' + response.status()).toBeTruthy()
    return response.json()
  }
  const login = { name: '白班接待', password: randomUUID() }
  const agent = await post('/auth/users', { ...login, role: 'agent' })
  async function session(name: string, sandbox = false): Promise<string> {
    const { id } = await post('/sessions', {
      agentId: 'mia',
      name,
      ...(sandbox && { channel: 'phone', simulation: { delayMs: 0, fail: false, sandbox: { tools: {} } } }),
    })
    await post('/sessions/' + id + '/takeover', {})
    return id
  }
  const say = (id: string, text: string, role = 'user') =>
    post('/sessions/' + id + '/messages', { role, text })
  const read = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function enter(desk: Page, hash = '') {
    await post('/auth/login', login, desk)
    await desk.goto(prefix + '/studio' + hash)
  }
  return { read, session, say, post, enter, agent }
}

test('坐席概览只统计非沙盒会话，连续留言按首条等待排序，阅读不清零，回复与新消息实时更新', async ({
  page,
  browser,
  baseURL,
}) => {
  const { read, session, say, post, enter } = await prepare(page)
  const oldest = await session('田女士')
  await say(oldest, '请核对进度')
  const next = await session('顾先生')
  await say(next, '需要帮忙')
  await say(oldest, '再补充一点')
  const answered = await session('周先生')
  await say(answered, '能退吗')
  await say(answered, '已受理', 'operator')
  const paused = await session('陈女士')
  await say(paused, '稍后处理')
  await post('/sessions/' + paused + '/pause', {})
  const ended = await session('已结束咨询')
  await say(ended, '结束')
  await post('/sessions/' + ended + '/end', {})
  await say(await session('沙盒演练', true), '模拟留言')
  const first = (await read()).sessions.find((s) => s.id === oldest)!.messages[0]
  const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
  try {
    const desk = await context.newPage()
    const restricted: string[] = []
    desk.on('request', (req) => {
      if (/\/api\/(?:usage|quality|models|settings|auth\/users|tenants)(?:[/?]|$)/.test(req.url()))
        restricted.push(req.url())
    })
    await enter(desk)
    const overview = desk.getByRole('region', { name: '接待概览' })
    const counts = overview.locator('strong')
    const contacts = desk.locator('.sc-contact')
    await expect(counts).toHaveText(['2', '3', '1'])
    await expect(overview.locator('time')).toHaveAttribute(
      'datetime',
      new Date(first.createdAt).toISOString(),
    )
    await overview.getByRole('button', { name: /暂停中/ }).click()
    await expect(contacts).toHaveText([/陈女士/])
    await overview.getByRole('button', { name: /人工会话/ }).click()
    await expect(contacts).toHaveCount(3)
    await expect(contacts.filter({ hasText: '沙盒' })).toHaveCount(0)
    const search = desk.getByLabel('搜索会话')
    await search.fill('顾先生')
    await expect(contacts).toHaveCount(1)
    await desk.getByLabel('回复客户').fill('顾先生专属草稿')
    await overview.getByRole('button', { name: /最久待回复.*田女士/ }).click()
    await expect(search).toHaveValue('')
    await expect(contacts).toHaveText([/田女士/, /顾先生/])
    await expect(desk.locator('.sc-ticket-title')).toContainText('田女士')
    await expect(contacts.first().locator('b')).toHaveCount(0)
    await expect(counts).toHaveText(['2', '3', '1'])
    await expect(desk.getByLabel('回复客户')).toHaveValue('')
    await desk.getByLabel('回复客户').fill('田女士您好')
    await desk.getByRole('button', { name: '发送', exact: true }).click()
    await expect(counts).toHaveText(['1', '3', '1'])
    await expect(contacts).toHaveText([/顾先生/])
    await expect(desk.locator('.sc-ticket-title')).toContainText('田女士')
    await overview.getByRole('button', { name: /最久待回复.*顾先生/ }).click()
    await expect(desk.getByLabel('回复客户')).toHaveValue('顾先生专属草稿')
    await say(next, '已解决', 'operator')
    await expect(overview).toContainText('暂无待回复会话')
    await say(oldest, '再问一件事')
    await expect(counts).toHaveText(['1', '3', '1'])
    await expect(contacts).toHaveText([/田女士/])
    await desk.getByRole('button', { name: '接待中', exact: true }).click()
    await expect(contacts.filter({ hasText: '沙盒演练' })).toHaveCount(1)
    expect(restricted).toEqual([])
  } finally {
    await context.close()
  }
})

test('窄屏坐席可从分配的挑战直链切回会话，在英文界面按最长等待接待', async ({ page }) => {
  const { read, session, post, say, enter, agent } = await prepare(page)
  const id = await session('等待处理的长姓名'.repeat(5))
  await say(id, '请记录')
  await say(id, '已记录', 'operator')
  await say(id, '补充问题')
  const messages = (await read()).sessions.find((s) => s.id === id)!.messages
  const mission = await post('/challenges', {
    title: '坐席接待质检',
    requestId: randomUUID(),
    copies: 1,
    assignees: [agent.id],
    turns: [{ sessionId: id, messageId: messages[0].id }],
  })
  await page.setViewportSize({ width: 320, height: 568 })
  await enter(page, '#quality/' + mission.id + '?tab=challenges')
  await expect(page.locator('.ch-page')).toContainText('坐席接待质检')
  await expect(page.locator('.sc-monitor')).toHaveCount(0)
  await page.getByRole('button', { name: '会话列表', exact: true }).click()
  await expect(page.locator('.sc-monitor strong')).toHaveText(['1', '1', '0'])
  await expect(page.locator('.sc-review b')).toHaveText('1')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English' }).check()
  await page.keyboard.press('Escape')
  const overview = page.getByRole('region', { name: 'Inbox overview' })
  await expect(overview).toBeInViewport()
  await expect(page.locator('.sc-contact')).toBeInViewport()
  await overview.getByRole('button', { name: /Awaiting/ }).click()
  await expect(overview.locator('time')).toHaveAttribute(
    'datetime',
    new Date(messages[2].createdAt).toISOString(),
  )
  await page.setViewportSize({ width: 720, height: 320 })
  await expect(page.locator('.sc-contact')).toBeInViewport()
  expect(await page.locator('.sc-inbox').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await overview.getByRole('button', { name: /Longest wait/ }).click()
  await expect(overview).not.toBeVisible()
  await expect(page.locator('.sc-history')).toContainText('补充问题')
  await expect(page.locator('.sc-list-back')).toBeInViewport()
  await page.locator('.sc-list-back').click()
  await expect(overview.getByRole('button', { name: /Awaiting/ })).toHaveAttribute('aria-pressed', 'true')
})
