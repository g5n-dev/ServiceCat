import { randomUUID } from 'node:crypto'
import { test as base, expect, type Page } from '@playwright/test'
import type { Session } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const field = (page: Page, visitor: boolean) =>
  page.getByLabel(visitor ? '输入消息' : '回复客户', { exact: true })
const history = '核对附件清单。'.repeat(180)

const test = base.extend<{ desk: Page }>({
  desk: async ({ browser, baseURL }, use) => {
    const desk = await browser.newPage({ baseURL, storageState: { cookies: [], origins: [] } })
    try {
      await use(desk)
    } finally {
      await desk.close()
    }
  },
})

// Chrome can keep an already open EventSource alive in offline emulation.
// End that stream as well, and let the app reconnect to the same real server.
async function enableDisconnect(page: Page) {
  await page.addInitScript(() => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        window.addEventListener(
          'dropStream',
          () => {
            this.close()
            this.dispatchEvent(new Event('error'))
          },
          { once: true },
        )
      }
    }
  })
}

async function disconnect(page: Page) {
  await page.context().setOffline(true)
  await page.evaluate(() => window.dispatchEvent(new Event('dropStream')))
  const reconnect = button(page, '重新连接')
  await expect(reconnect).toBeVisible()
  return async () => {
    await page.context().setOffline(false)
    await expect(reconnect).toHaveCount(0)
  }
}

async function setup(guest: Page, desk: Page, count = 1) {
  const password = randomUUID()
  const slug = 'history-' + password.slice(0, 8)
  const prefix = '/t/' + slug
  const api = prefix + '/api/'
  const post = async (path: string, data: object) => {
    const r = await guest.request.post(path, { data })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  await post('/api/tenants', { name: '阅读恢复验证', slug, password })
  await post(api + 'auth/login', { name: 'admin', password })
  await post(api + 'auth/users', { name: '值班客服', role: 'agent', password })
  await Promise.all([enableDisconnect(guest), enableDisconnect(desk)])
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  await button(guest, '转人工').click()
  await expect(button(guest, '已转人工')).toBeVisible()
  const session = async (): Promise<Session> =>
    (await (await guest.request.get(api + 'client/state')).json()).sessions[0]
  const id = (await session()).id
  for (let i = 1; i <= count; i++)
    await post(api + 'client/sessions/' + id + '/messages', { text: count === 1 ? history : '记录 ' + i })
  await desk.goto(prefix + '/studio')
  await desk.getByLabel('账户名', { exact: true }).fill('值班客服')
  await desk.getByLabel('密码', { exact: true }).fill(password)
  await button(desk, '登录').click()
  await expect(desk.locator('.sc-contact')).toHaveCount(1)
  return {
    session,
    unread: async () => (await (await guest.request.get(api + 'state')).json()).sessions[0].unread,
  }
}

async function send(page: Page, visitor: boolean, text: string) {
  await field(page, visitor).fill(text)
  await button(page, '发送').click()
  await expect(field(page, visitor)).toHaveValue('')
}

// Let the real stream deliver the message first. Only its HTTP response is held.
async function deferReceipt(page: Page) {
  let release!: () => void
  const hold = new Promise<void>((resolve) => (release = resolve))
  await page.route(
    '**/sessions/*/messages',
    async (route) => {
      const response = await route.fetch()
      await hold
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  return release
}

for (const visitor of [true, false]) {
  test(
    (visitor ? '访客' : '坐席') +
      '翻看历史时离线发送失败，恢复后补齐对方消息但不跳到底部，主动重试后跟随最新',
    async ({ page, desk }) => {
      const { session } = await setup(page, desk)
      const [reader, other] = visitor ? [page, desk] : [desk, page]
      const log = reader.locator(visitor ? '.portal-stream' : '.sc-history')
      const input = field(reader, visitor)
      const draft = '稍后再试的消息'
      const incoming = '离线期间发来的新回复'
      await input.fill(draft)
      await expect(log).toContainText(history)
      const position = () => log.evaluate((el) => el.scrollTop)
      await log.evaluate((el) => {
        el.scrollTop = 112
      })
      await expect.poll(position).toBe(112)
      const reconnect = await disconnect(reader)
      await button(reader, '发送').click()
      await expect(reader.getByText('连接中断，请检查网络后重试', { exact: true })).toBeVisible()
      await send(other, !visitor, incoming)
      await expect(log).not.toContainText(incoming)
      await reconnect()
      await expect(log).toContainText(incoming)
      await expect(input).toHaveValue(draft)
      await expect.poll(position).toBe(112)
      await button(reader, '发送').click()
      await expect(input).toHaveValue('')
      await expect(log.getByText(draft, { exact: true })).toBeInViewport()
      const messages = (await session()).messages
      expect(messages.filter((m) => m.text === draft)).toHaveLength(1)
      expect(messages.at(-1)?.text).toBe(draft)
    },
  )

  test(
    (visitor ? '访客' : '坐席') + '先收到自己的消息再收到 HTTP 回执，只跟随一次，不打断再次翻阅',
    async ({ page, desk }) => {
      await setup(page, desk)
      const reader = visitor ? page : desk
      const input = field(reader, visitor)
      const log = reader.locator(visitor ? '.portal-stream' : '.sc-history')
      const draft = '已送达，回执晚到'
      await input.fill(draft)
      const position = () => log.evaluate((el) => el.scrollTop)
      await log.evaluate((el) => {
        el.scrollTop = 112
      })
      await expect.poll(position).toBe(112)
      const release = await deferReceipt(reader)
      try {
        await button(reader, '发送').click()
        await expect(log.getByText(draft, { exact: true })).toBeInViewport()
        await expect(input).toHaveValue(draft)
        await log.evaluate((el) => {
          el.scrollTop = 72
        })
        await expect.poll(position).toBe(72)
      } finally {
        release()
      }
      await expect(input).toHaveValue('')
      await expect.poll(position).toBe(72)
    },
  )
}

for (const pendingScroll of [true, false]) {
  const timing = pendingScroll ? '浏览器尚未派发滚动事件' : '重新翻到发送前的同一位置'
  test('访客收到回执时' + timing + '，下一条客服消息也不抢走阅读位置', async ({ page, desk }) => {
    await setup(page, desk)
    const log = page.locator('.portal-stream')
    const draft = '请核对原清单'
    const input = field(page, true)
    const position = () => log.evaluate((el) => el.scrollTop)
    await input.fill(draft)
    await log.evaluate((el) => {
      el.scrollTop = 112
      el.dispatchEvent(new Event('scroll'))
    })
    await expect.poll(position).toBe(112)
    const desired = pendingScroll ? 72 : 112
    const release = await deferReceipt(page)
    try {
      await button(page, '发送').click()
      await expect(log.getByText(draft, { exact: true })).toBeInViewport()
      await expect(input).toHaveValue(draft)
      await log.evaluate(
        (el, { desired, pendingScroll }) =>
          new Promise<void>((resolve) => {
            el.addEventListener(
              'scroll',
              (event) => {
                // Hold just the notification. The DOM has already scrolled.
                if (pendingScroll) event.stopImmediatePropagation()
                resolve()
              },
              { capture: true, once: true },
            )
            el.scrollTop = desired
          }),
        { desired, pendingScroll },
      )
      await expect.poll(position).toBe(desired)
    } finally {
      release()
    }
    await expect(input).toHaveValue('')
    await expect.poll(position).toBe(desired)
    if (pendingScroll) await log.evaluate((el) => el.dispatchEvent(new Event('scroll')))
    await send(desk, false, '已经核对，请继续翻阅')
    await expect(log).toContainText('已经核对，请继续翻阅')
    await expect.poll(position).toBe(desired)
  })
}

test('手机坐席离线打开已有未读会话，恢复后无新消息也能同步已读并清除错误', async ({ page, desk }) => {
  await desk.setViewportSize({ width: 375, height: 750 })
  const { unread } = await setup(page, desk)
  await expect.poll(unread).toBe(1)
  const reconnect = await disconnect(desk)
  await desk.locator('.sc-contact').click()
  await expect(desk.locator('.sc-history')).toContainText(history)
  await field(desk, false).fill('断线时写的回复')
  await reconnect()
  await expect.poll(unread).toBe(0)
  await expect(desk.getByRole('alert')).toHaveCount(0)
  await expect(field(desk, false)).toHaveValue('断线时写的回复')
  await button(desk, '返回会话列表').click()
  await expect(desk.locator('.sc-contact b')).toHaveCount(0)
})

test('手机坐席翻到更早消息后返回列表，期间收到消息，再次打开仍定位原记录', async ({ page, desk }) => {
  await desk.setViewportSize({ width: 375, height: 750 })
  await setup(page, desk, 87)
  const open = () => desk.locator('.sc-contact').click()
  await open()
  const log = desk.locator('.sc-history')
  const anchor = log.getByText('记录 3', { exact: true })
  await button(desk, '查看更早的消息').click()
  await anchor.scrollIntoViewIfNeeded()
  await field(desk, false).fill('仍在核对')
  await expect(anchor).toBeInViewport()
  const offset = () => anchor.evaluate((el) => el.getBoundingClientRect().top)
  const before = await offset()
  await button(desk, '返回会话列表').click()
  await send(page, true, '稍后补充的内容')
  await expect(desk.locator('.sc-contact')).toContainText('稍后补充的内容')
  await open()
  await expect(log).toContainText('稍后补充的内容')
  await expect(field(desk, false)).toHaveValue('仍在核对')
  await expect(anchor).toBeInViewport()
  await expect.poll(async () => Math.abs((await offset()) - before)).toBeLessThan(2)
  await button(desk, '发送').click()
  await expect(log.getByText('仍在核对', { exact: true })).toBeInViewport()
})
