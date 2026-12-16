import { expect, test, type Page } from '@playwright/test'
import type { Session } from '../shared'

test('首次获取身份遇到临时故障，不误退登录，自动恢复原链接', async ({ page }) => {
  let attempts = 0
  await page.route('**/api/auth/me', (route) =>
    ++attempts === 1 ? route.fulfill({ status: 503, body: '' }) : route.continue(),
  )
  await page.goto('/studio#voice?tab=voice')
  await expect(page.getByRole('button', { name: '重新连接', exact: true })).toBeVisible()
  await expect(page.getByLabel('账户名', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '开始对话', exact: true })).toBeVisible()
  await expect(page).toHaveURL(/#voice\?tab=voice$/)
  expect(attempts).toBeGreaterThanOrEqual(2)
})

test('移动端断连保留草稿，手动重连补齐离线期间的消息，不刷新页面', async ({ page, request }) => {
  const s: Session = await (
    await request.post('/api/sessions', { data: { agentId: 'mia', name: '恢复测试' } })
  ).json()
  const path = '/api/sessions/' + s.id
  try {
    await request.post(path + '/takeover', { data: {} })
    await page.setViewportSize({ width: 320, height: 740 })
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
    let disconnected = false
    await page.route('**/api/events', (route) => (disconnected ? route.abort() : route.continue()))
    await page.goto('/studio#sessions/' + s.id)
    const field = page.locator('.composer textarea')
    const draft = '暂未发出的回复'
    await field.fill(draft)
    disconnected = true
    await page.evaluate(() => window.dispatchEvent(new Event('dropStream')))
    const reconnect = page.getByRole('button', { name: '重新连接', exact: true })
    await expect(reconnect).toBeInViewport()
    await expect(field).toBeInViewport()
    const text = '离线期间的回复'
    expect((await request.post(path + '/messages', { data: { text } })).ok()).toBeTruthy()
    await expect(page.locator('.transcript')).not.toContainText(text)
    disconnected = false
    await reconnect.click()
    await expect(reconnect).toHaveCount(0)
    await expect(field).toHaveValue(draft)
    await expect(page.locator('.transcript')).toContainText(text)
    await expect(page).toHaveURL(new RegExp('#sessions/' + s.id + '$'))
  } finally {
    await request.post(path + '/end', { data: {} })
  }
})

test('访问不存在的租户时说明原因，不展示登录或反复请求', async ({ page }) => {
  let calls = 0
  page.on('request', (r) => {
    if (r.url().endsWith('/api/auth/me')) calls++
  })
  await page.goto('/t/nonexistent-tenant/studio#sessions')
  await expect(page.getByText('租户不存在或已停用')).toBeVisible()
  await expect(page.getByLabel('账户名', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect.poll(() => calls).toBe(2)
})

// Keep real authentication and snapshots. Pause only the native transport so a
// lost stream can be simulated without sending the browser's error event.
async function managedStream(page: Page) {
  await page.clock.install()
  await page.addInitScript(() => {
    const Source = window.EventSource
    let attempt = 0
    window.EventSource = class extends Source {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options)
        document.documentElement.dataset.connections = String(++attempt)
        window.addEventListener('inject-frame', this.inject)
      }
      inject = (event: Event) => {
        const { kind, data } = (event as CustomEvent).detail
        if (kind === 'silence') super.close()
        else this.dispatchEvent(new MessageEvent(kind, { data }))
      }
      close() {
        window.removeEventListener('inject-frame', this.inject)
        super.close()
      }
    }
  })
  const frame = (kind: string, data = '{}') =>
    page.evaluate(
      (detail) => {
        window.dispatchEvent(new CustomEvent('inject-frame', { detail }))
      },
      { kind, data },
    )
  const connections = () => page.locator('html').getAttribute('data-connections')
  const reconnect = page.getByRole('button', { name: '重新连接', exact: true })
  await page.goto('/studio#agents')
  const search = page.getByPlaceholder('搜索智能体')
  await search.fill('断开期间的草稿')
  await expect.poll(connections).toBe('1')
  return { frame, connections, reconnect, search }
}

test('事件流无声断开时自动重连，有心跳或有效增量时保持连接', async ({ page }) => {
  const { frame, connections, reconnect, search } = await managedStream(page)
  await frame('silence')
  await page.clock.fastForward(30_000)
  await frame('heartbeat')
  await page.clock.fastForward(30_000)
  await expect(reconnect).toHaveCount(0)
  await frame('patch', JSON.stringify({ sessions: [], events: [], tasks: [] }))
  await page.clock.fastForward(30_000)
  expect(await connections()).toBe('1')
  await expect(reconnect).toHaveCount(0)
  await page.clock.fastForward(6_000)
  await expect(reconnect).toBeVisible()
  await expect(search).toHaveValue('断开期间的草稿')
  await page.clock.fastForward(1_500)
  await expect.poll(connections).toBe('2')
  await expect(reconnect).toHaveCount(0)
  await expect(search).toHaveValue('断开期间的草稿')
})

test('后台冻结不反复重连，回到前台后恢复心跳检查', async ({ page }) => {
  const { frame, connections, reconnect } = await managedStream(page)
  const visibility = (hidden: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value })
      document.dispatchEvent(new Event('visibilitychange'))
    }, hidden)
  await frame('silence')
  await visibility(true)
  await page.clock.fastForward(180_000)
  await visibility(false)
  await page.clock.fastForward(30_000)
  await expect(reconnect).toHaveCount(0)
  expect(await connections()).toBe('1')
  await page.clock.fastForward(6_000)
  await expect(reconnect).toBeVisible()
  await page.clock.fastForward(1_500)
  await expect.poll(connections).toBe('2')
  await expect(reconnect).toHaveCount(0)
})

test('损坏的快照、增量和 token 不覆盖当前页面，逐次重新获取快照', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const { frame, connections, reconnect, search } = await managedStream(page)
  const broken = [
    ['snapshot', '{"agents":'],
    ['snapshot', '{"sessions":[],"tasks":[],"events":[]}'],
    ['patch', 'null'],
    ['patch', '{"sessions":[null],"tasks":[],"events":[]}'],
    ['patch', '{"sessions":[],"tasks":[],"events":[],"agents":[{"id":"broken"}]}'],
    ['tokens', '[{"sessionId":"a","messageId":"b","text":[]}]'],
  ]
  for (const [index, [kind, data]] of broken.entries()) {
    await frame(kind, data)
    await expect(reconnect).toBeVisible()
    await expect(search).toHaveValue('断开期间的草稿')
    await page.clock.fastForward(1_500)
    await expect.poll(connections).toBe(String(index + 2))
    await expect(reconnect).toHaveCount(0)
    await expect(search).toHaveValue('断开期间的草稿')
  }
  expect(errors).toEqual([])
})

test('只有心跳没有首个快照时保留握手时限，重连成功后再显示工作空间', async ({ page }) => {
  await page.clock.install()
  await page.addInitScript(() => {
    const Source = window.EventSource
    let first = true
    window.EventSource = class extends Source {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options)
        if (!first) return
        first = false
        super.close()
        window.setTimeout(() => this.dispatchEvent(new MessageEvent('heartbeat', { data: '{}' })), 5_000)
        document.documentElement.dataset.held = '1'
      }
    }
  })
  await page.goto('/studio#agents')
  await expect(page.locator('html')).toHaveAttribute('data-held', '1')
  await page.clock.fastForward(5_500)
  await page.clock.fastForward(7_000)
  await expect(page.getByRole('button', { name: '重新连接', exact: true })).toBeVisible()
  await expect(page.getByPlaceholder('搜索智能体')).toHaveCount(0)
  await page.clock.fastForward(1_500)
  await expect(page.getByPlaceholder('搜索智能体')).toBeVisible()
})
