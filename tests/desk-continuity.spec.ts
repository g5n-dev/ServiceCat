import { randomUUID } from 'node:crypto'
import { test as base, expect, type Page, type Route } from '@playwright/test'
import type { Session } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const input = (page: Page) => page.getByLabel('输入消息', { exact: true })
const reply = (page: Page) => page.getByLabel('回复客户', { exact: true })
const file = { name: '回访.txt', mimeType: 'text/plain', buffer: Buffer.from('用户回访') }
const attach = (page: Page) => page.locator('input[type=file]').setInputFiles(file)
const state = async (guest: Page): Promise<Session[]> =>
  (await (await guest.request.get('/api/client/state')).json()).sessions
const sessionsPath = '**/sessions/*/messages'

const test = base.extend<{ actors: { guest: Page; agent: Page; second: Page } }>({
  actors: async ({ browser, baseURL, request }, use) => {
    const empty = { baseURL, storageState: { cookies: [], origins: [] } }
    const first = await browser.newContext(empty)
    const other = await browser.newContext(empty)
    const guest = await first.newPage(),
      agent = await first.newPage(),
      second = await other.newPage()
    const name = '回访坐席' + Date.now(),
      password = randomUUID()
    const response = await request.post('/api/auth/users', { data: { name, password, role: 'agent' } })
    expect(response.ok()).toBeTruthy()
    const account = await response.json()
    try {
      await Promise.all(
        [guest, second].map(async (page) => {
          await page.setViewportSize({ width: 375, height: 800 })
          await page.goto('/chat')
          await button(page, '以访客身份咨询').click()
          await expect(input(page)).toBeVisible()
        }),
      )
      await agent.goto('/studio')
      await agent.getByLabel('账户名', { exact: true }).fill(name)
      await agent.getByLabel('密码', { exact: true }).fill(password)
      await button(agent, '登录').click()
      await expect(agent.getByText('客服工作台')).toBeVisible()
      await use({ guest, agent, second })
    } finally {
      for (const page of [guest, second]) {
        for (const s of await state(page))
          if (s.status !== 'ended')
            await page.request.post('/api/client/sessions/' + s.id + '/end', { data: {} })
      }
      await Promise.all([first.close(), other.close()])
      await request.put('/api/auth/users/' + account.id, { data: { enabled: false } })
    }
  },
})

async function openChat(guest: Page, text: string) {
  await button(guest, '转人工').click()
  await expect(button(guest, '已转人工')).toBeVisible()
  await input(guest).fill(text)
  await button(guest, '发送').click()
  await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
  await expect(input(guest)).toHaveValue('')
}
async function pick(agent: Page, needle: string) {
  await agent.locator('.sc-contact').filter({ hasText: needle }).click()
  await expect(agent.locator('.sc-history')).toContainText(needle)
}
async function hold(page: Page, path: string) {
  let resume!: () => void, started!: () => void
  const entered = new Promise<void>((r) => (started = r))
  const gate = new Promise<void>((r) => (resume = r))
  await page.route(
    path,
    async (route) => {
      started()
      await gate
      await route.continue()
    },
    { times: 1 },
  )
  return { entered, resume }
}

test('访客转人工待确认时阻止重复开单，回到历史会话后恢复对应草稿和附件', async ({ actors: { guest } }) => {
  const first = '咨询 A ' + randomUUID(),
    second = '咨询 B ' + randomUUID()
  const gate = await hold(guest, '**/api/client/sessions')
  try {
    await button(guest, '转人工').click()
    await gate.entered
    await expect(button(guest, '转人工')).toBeDisabled()
    await expect(button(guest, '新咨询')).toBeDisabled()
  } finally {
    gate.resume()
  }
  await expect(button(guest, '已转人工')).toBeVisible()
  await input(guest).fill(first)
  await button(guest, '发送').click()
  await expect(input(guest)).toHaveValue('')
  await input(guest).fill('甲的附件草稿')
  await attach(guest)
  await button(guest, '新咨询').click()
  await expect(input(guest)).toHaveValue('')
  await expect(guest.locator('.af-drafts')).toHaveCount(0)
  await openChat(guest, second)
  await input(guest).fill('乙的消息')
  await button(guest, '咨询记录').click()
  await guest.getByRole('dialog').getByText(first).click()
  await expect(input(guest)).toHaveValue('甲的附件草稿')
  await expect(guest.locator('.af-drafts')).toContainText(file.name)
  await button(guest, '发送').click()
  await expect(guest.locator('.portal-turn.user').last()).toContainText('甲的附件草稿')
  await expect(input(guest)).toHaveValue('')
  await button(guest, '咨询记录').click()
  await guest.getByRole('dialog').getByText(second).click()
  await expect(input(guest)).toHaveValue('乙的消息')
  await expect(guest.locator('.af-drafts')).toHaveCount(0)
  const sessions = await state(guest)
  expect(sessions).toHaveLength(2)
  expect(sessions.find((s) => s.messages[0]?.text === second)?.messages).toHaveLength(1)
})

test('坐席发送中切换客户再返回，发送锁不会丢失，失败后可原样重试', async ({
  actors: { guest, second, agent },
}) => {
  const first = '客户 A ' + randomUUID(),
    other = '客户 B ' + randomUUID()
  await openChat(guest, first)
  await openChat(second, other)
  await pick(agent, first)
  await reply(agent).fill('只给甲的回复')
  await attach(agent)
  const gate = await hold(agent, sessionsPath)
  try {
    await button(agent, '发送').click()
    await gate.entered
    await pick(agent, other)
    await expect(reply(agent)).toHaveValue('')
    await expect(agent.locator('.af-drafts')).toHaveCount(0)
    await reply(agent).fill('给乙的草稿')
    await pick(agent, first)
    await expect(button(agent, '发送')).toBeDisabled()
    await expect(reply(agent)).not.toBeEditable()
    await pick(agent, other)
  } finally {
    gate.resume()
  }
  await expect(guest.locator('.portal-turn.operator')).toContainText('只给甲的回复')
  await expect(reply(agent)).toHaveValue('给乙的草稿')
  await agent.route(sessionsPath, (r) => r.fulfill({ status: 503, json: { error: '坐席临时不可用' } }), {
    times: 1,
  })
  await button(agent, '发送').click()
  await expect(agent.getByRole('alert')).toContainText('坐席临时不可用')
  await pick(agent, '只给甲的回复')
  await expect(reply(agent)).toHaveValue('')
  await pick(agent, other)
  await expect(agent.getByRole('alert')).toContainText('坐席临时不可用')
  await expect(reply(agent)).toHaveValue('给乙的草稿')
  await button(agent, '发送').click()
  await expect(second.locator('.portal-turn.operator')).toContainText('给乙的草稿')
  await expect(reply(agent)).toHaveValue('')
  expect((await state(guest))[0].messages.map((m) => m.text)).toEqual([first, '只给甲的回复'])
  expect((await state(second))[0].messages.map((m) => m.text)).toEqual([other, '给乙的草稿'])
})

test('坐席暂停操作晚返回时不会把正在接待的另一位客户切走', async ({ actors: { guest, second, agent } }) => {
  const first = '暂停甲 ' + randomUUID(),
    other = '保持乙 ' + randomUUID()
  await openChat(guest, first)
  await openChat(second, other)
  await pick(agent, first)
  const gate = await hold(agent, '**/sessions/*/pause')
  try {
    await button(agent, '暂停接待').click()
    await gate.entered
    await pick(agent, other)
    await reply(agent).fill('继续给乙输入')
  } finally {
    gate.resume()
  }
  await expect.poll(async () => (await state(guest))[0].status).toBe('paused')
  await expect(agent.locator('.sc-history')).toContainText(other)
  await expect(reply(agent)).toHaveValue('继续给乙输入')
  await button(agent, '发送').click()
  await expect(second.locator('.portal-turn.operator')).toContainText('继续给乙输入')
})

async function dropAfterCommit(route: Route) {
  const committed = await route.fetch()
  expect(committed.ok()).toBeTruthy()
  await route.abort('connectionreset')
}
test('服务端已收消息但响应丢失，双方重试仅落一条，主动再发同文仍算新消息', async ({
  actors: { guest, agent },
}) => {
  const first = '重试检查 ' + randomUUID()
  await openChat(guest, first)
  await pick(agent, first)
  for (const [sender, field, message] of [
    [agent, reply(agent), '坐席已收'],
    [guest, input(guest), '访客已收'],
  ] as const) {
    await sender.route(sessionsPath, dropAfterCommit, { times: 1 })
    await field.fill(message)
    await attach(sender)
    await button(sender, '发送').click()
    await expect(sender.getByRole(sender === guest ? 'status' : 'alert')).toBeVisible()
    await expect(field).toHaveValue(message)
    await expect(sender.locator('.af-drafts')).toContainText(file.name)
    const retried = sender.waitForResponse(
      (r) => r.url().endsWith('/messages') && r.request().method() === 'POST',
    )
    await button(sender, '发送').click()
    expect(await (await retried).json()).toMatchObject({ ok: true, duplicate: true })
    await expect(field).toHaveValue('')
    let messages = (await state(guest))[0].messages.filter((m) => m.text === message)
    expect(messages).toHaveLength(1)
    expect(messages[0].attachments?.[0]?.name).toBe(file.name)
    await field.fill(message)
    await button(sender, '发送').click()
    await expect(field).toHaveValue('')
    messages = (await state(guest))[0].messages.filter((m) => m.text === message)
    expect(messages).toHaveLength(2)
  }
})

test('访客首次建会话响应丢失后重试沿用原请求，发新消息不重复建单', async ({ actors: { guest } }) => {
  await guest.route('**/api/client/sessions', dropAfterCommit, { times: 1 })
  await input(guest).fill('新会话首条')
  await attach(guest)
  await button(guest, '转人工').click()
  await expect(guest.getByRole('status')).toBeVisible()
  await expect(input(guest)).toHaveValue('新会话首条')
  await expect(guest.locator('.af-drafts')).toContainText(file.name)
  expect(await state(guest)).toHaveLength(1)
  await button(guest, '转人工').click()
  await expect(button(guest, '已转人工')).toBeVisible()
  await button(guest, '发送').click()
  await expect(input(guest)).toHaveValue('')
  const sessions = await state(guest)
  expect(sessions).toHaveLength(1)
  expect(sessions[0].messages).toHaveLength(1)
  expect(sessions[0].messages[0].text).toBe('新会话首条')
  expect(sessions[0].messages[0].attachments?.[0].name).toBe(file.name)
})

test('访客发送等待中可切换咨询，旧响应不能清空新输入，暂停并恢复后仍可发送', async ({
  actors: { guest, agent },
}) => {
  const first = '访客发出 ' + randomUUID()
  await openChat(guest, first)
  const gate = await hold(guest, sessionsPath)
  await input(guest).fill('稍后送达')
  try {
    await button(guest, '发送').click()
    await gate.entered
    await expect(guest.locator('.reply-wait')).toHaveText('正在发送…')
    await button(guest, '新咨询').click()
    await expect(guest.locator('.reply-wait')).toHaveCount(0)
    await expect(input(guest)).toHaveValue('')
    await input(guest).fill('未开始的草稿')
    await attach(guest)
  } finally {
    gate.resume()
  }
  await expect.poll(async () => (await state(guest))[0]?.messages.at(-1)?.text).toBe('稍后送达')
  await expect(input(guest)).toHaveValue('未开始的草稿')
  await expect(guest.locator('.af-drafts')).toContainText(file.name)
  await button(guest, '咨询记录').click()
  await guest.getByRole('dialog').getByText(first).click()
  await expect(input(guest)).toHaveValue('')
  await input(guest).fill('恢复后再发')
  await pick(agent, '稍后送达')
  await button(agent, '暂停接待').click()
  await expect(guest.getByText('接待已暂停')).toBeVisible()
  await expect(button(guest, '发送')).toBeDisabled()
  await button(agent, '恢复 AI').click()
  await expect(button(guest, '发送')).toBeEnabled()
  await button(guest, '转人工').click()
  await expect(button(guest, '已转人工')).toBeVisible()
  await expect(input(guest)).toHaveValue('恢复后再发')
  await button(guest, '发送').click()
  await expect(agent.locator('.sc-history')).toContainText('恢复后再发')
  await button(guest, '咨询记录').click()
  await guest.getByRole('dialog').getByText('未开始的草稿').click()
  await expect(input(guest)).toHaveValue('未开始的草稿')
  await expect(guest.locator('.af-drafts')).toContainText(file.name)
})

test('访客消息已送达但确认丢失，坐席结束会话后重试不会跨会话重复发送', async ({
  actors: { guest, agent },
}) => {
  const first = '已结束会话 ' + randomUUID()
  await openChat(guest, first)
  await pick(agent, first)
  await guest.route(sessionsPath, dropAfterCommit, { times: 1 })
  await input(guest).fill('原会话已收到')
  await button(guest, '发送').click()
  await expect(guest.getByRole('status')).toBeVisible()
  await expect(agent.locator('.sc-history')).toContainText('原会话已收到')
  await button(agent, '结束会话').click()
  await button(agent, '确认结束').click()
  await expect(input(guest)).toHaveAttribute('placeholder', /已结束/)
  await button(guest, '发送').click()
  await expect(input(guest)).toHaveValue('')
  const sessions = await state(guest)
  expect(sessions).toHaveLength(1)
  expect(sessions[0].messages.map((m) => m.text)).toEqual([first, '原会话已收到'])
})

test('按键搜索不会抢焦点，手机坐席来回切换后附件与多行草稿按客户隔离', async ({
  actors: { guest, second, agent },
}) => {
  const first = 'return-a-' + randomUUID(),
    other = 'return-b-' + randomUUID()
  await openChat(guest, first)
  await openChat(second, other)
  await pick(agent, other)
  const search = agent.getByLabel('搜索会话')
  await search.pressSequentially(first)
  await expect(search).toHaveValue(first)
  await expect(search).toBeFocused()
  await expect(agent.locator('.sc-history')).toContainText(first)
  await search.clear()
  await agent.setViewportSize({ width: 375, height: 800 })
  await button(agent, '返回会话列表').click()
  await pick(agent, first)
  await reply(agent).fill('第一行')
  await reply(agent).press('Shift+Enter')
  await reply(agent).pressSequentially('second line')
  await attach(agent)
  await button(agent, '返回会话列表').click()
  await pick(agent, other)
  await expect(reply(agent)).toHaveValue('')
  await expect(agent.locator('.af-drafts')).toHaveCount(0)
  await button(agent, '返回会话列表').click()
  await pick(agent, first)
  await expect(reply(agent)).toHaveValue('第一行\nsecond line')
  await expect(agent.locator('.af-drafts')).toContainText(file.name)
  expect(await agent.evaluate(() => document.body.scrollWidth <= innerWidth + 1)).toBeTruthy()
  await reply(agent).press('Enter')
  await expect(guest.locator('.portal-turn.operator')).toContainText('second line')
  await expect(reply(agent)).toHaveValue('')
  expect((await state(guest))[0].messages.at(-1)?.text).toBe('第一行\nsecond line')
  expect((await state(second))[0].messages).toHaveLength(1)
})
