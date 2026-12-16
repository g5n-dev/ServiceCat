import { randomUUID } from 'node:crypto'
import { test, expect, type Page, type Locator } from '@playwright/test'
import type { Session } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function stallAndRetry(
  page: Page,
  field: Locator,
  text: string,
  send: Locator,
  retry = send,
  commit = false,
) {
  const ids: string[] = []
  let mark!: () => void
  const entered = new Promise<void>((resolve) => (mark = resolve))
  await page.route('**/sessions/*/messages', async (route) => {
    ids.push(route.request().postDataJSON().clientMessageId)
    if (ids.length === 1) {
      // Keep the HTTP response open until the browser deadline is reached.
      if (commit) expect((await route.fetch()).ok()).toBeTruthy()
      mark()
      return
    }
    await route.continue()
  })
  await field.fill(text)
  await send.click()
  await entered
  await page.clock.fastForward(21_000)
  await expect(field).toHaveValue(text)
  await expect(retry).toBeEnabled()
  expect(ids).toHaveLength(1)
  await retry.click()
  await expect(field).toHaveValue('')
  expect(ids[0]).toBeTruthy()
  expect(ids).toEqual([ids[0], ids[0]])
}

test('工作台与语音文字输入遇到挂起请求时释放发送锁，原稿、回执保留到手动重试', async ({ page, request }) => {
  await page.clock.install()
  for (const route of ['sessions', 'voice']) {
    const s: Session = await (
      await request.post('/api/sessions', {
        data: { agentId: 'mia', channel: route === 'voice' ? 'voice' : 'chat' },
      })
    ).json()
    try {
      await page.goto('/studio#' + route + '/' + s.id)
      if (route === 'voice') {
        await button(page, '关闭自动朗读').click()
        await stallAndRetry(
          page,
          page.getByPlaceholder('也可以输入文字与智能体对话'),
          '文字补充',
          button(page, '发送文字'),
        )
      } else {
        await stallAndRetry(
          page,
          page.locator('.composer textarea'),
          '咨询订单 SC20260519',
          button(page, '发送'),
          button(page, '重试发送'),
          true,
        )
      }
      await page.unroute('**/sessions/*/messages')
      const sessions: Session[] = (await (await request.get('/api/state')).json()).sessions
      expect(sessions.find((x) => x.id === s.id)?.messages.filter((m) => m.role === 'user')).toHaveLength(1)
    } finally {
      await request.post('/api/sessions/' + s.id + '/end', { data: {} })
    }
  }
})

test('访客和坐席双方在响应挂起后都能手动重试，已落库的消息只出现一次', async ({
  browser,
  request,
  baseURL,
}) => {
  const name = '超时测试' + Date.now(),
    password = randomUUID()
  const agent = await (
    await request.post('/api/auth/users', { data: { name, password, role: 'agent' } })
  ).json()
  const ctx = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
  const guest = await ctx.newPage(),
    desk = await ctx.newPage()
  let id = ''
  try {
    await guest.clock.install()
    await guest.goto('/chat')
    await button(guest, '以访客身份咨询').click()
    await button(guest, '转人工').click()
    await expect(button(guest, '已转人工')).toBeVisible()
    const current = async (): Promise<Session> =>
      (await (await guest.request.get('/api/client/state')).json()).sessions[0]
    id = (await current()).id
    await stallAndRetry(
      guest,
      guest.getByLabel('输入消息'),
      '挂起消息',
      button(guest, '发送'),
      undefined,
      true,
    )
    await desk.goto('/studio')
    await desk.getByLabel('账户名', { exact: true }).fill(name)
    await desk.getByLabel('密码', { exact: true }).fill(password)
    await button(desk, '登录').click()
    await desk.getByLabel('搜索会话').fill(id)
    await desk.locator('.sc-contact').click()
    await stallAndRetry(desk, desk.getByLabel('回复客户'), '已收到', button(desk, '发送'), undefined, true)
    expect((await current()).messages.map((m) => m.text)).toEqual(['挂起消息', '已收到'])
  } finally {
    if (id) await guest.request.post('/api/client/sessions/' + id + '/end', { data: {} })
    await ctx.close()
    await request.put('/api/auth/users/' + agent.id, { data: { enabled: false } })
  }
})

test('已收到服务端回执且任务仍在执行时延长等待，不自动重放或中断', async ({ page, request }) => {
  const s: Session = await (
    await request.post('/api/sessions', {
      data: { agentId: 'mia', channel: 'chat', simulation: { delayMs: 2200, fail: false } },
    })
  ).json()
  try {
    await page.clock.install()
    await page.goto('/studio#sessions/' + s.id)
    const field = page.locator('.composer textarea')
    const text = '查订单 SC20260519'
    const sent: string[] = []
    page.on('request', (r) => {
      if (/\/(messages|interrupt)$/.test(r.url())) sent.push(r.url())
    })
    await field.fill(text)
    await button(page, '发送').click()
    await expect(page.locator('.transcript .bubble').first()).toContainText(text)
    await page.clock.fastForward(21_000)
    await expect(field).not.toBeEditable()
    await expect(page.locator('.transcript')).toContainText('已发货')
    await expect(field).toHaveValue('')
    expect(sent).toHaveLength(1)
  } finally {
    await request.post('/api/sessions/' + s.id + '/end', { data: {} })
  }
})
