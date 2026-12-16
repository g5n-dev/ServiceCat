import { randomUUID } from 'node:crypto'
import { test, expect, request } from '@playwright/test'
import type { State } from '../shared'

test('管理员在独立租户启用对外服务，四类调用示例可用，密钥只显示一次、更换和关闭立即生效', async ({
  page,
  baseURL,
}) => {
  const password = randomUUID()
  const slug = 'entry-' + password.slice(0, 8)
  const prefix = '/t/' + slug
  const api = prefix + '/api'
  const studio = prefix + '/studio#capabilities'
  const entry = api + '/entry'
  const config = api + '/entry-settings'
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog', { name: '对外服务' })
  const action = (name: string) => dialog.getByRole('button', { name, exact: true })
  const sample = dialog.locator('.entry-sample code')
  const key = dialog.locator('.entry-key code')
  const settings = async () => (await page.request.get(config)).json()
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  expect(
    (await page.request.post('/api/tenants', { data: { slug, name: '本机入口验收', password } })).status(),
  ).toBe(201)
  expect(
    (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
  ).toBeTruthy()
  const base = baseURL + entry
  expect(await settings()).toMatchObject({ baseUrl: base, enabled: false })
  // Capture deliberate clipboard actions without touching the system clipboard.
  const copies: string[] = []
  await page.exposeFunction('entryCopy', (value: string) => {
    copies.push(value)
  })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: (window as Window & { entryCopy?: unknown }).entryCopy },
    })
  })
  await page.goto(studio)
  await button('对外服务').click()
  await dialog.getByLabel('选择智能体').selectOption('mia')
  await action('启用服务').click()
  await page.getByRole('dialog', { name: '启用服务' }).getByRole('button', { name: '取消' }).click()
  expect((await settings()).enabled).toBe(false)
  await action('启用服务').click()
  await button('确认启用').click()
  await expect(key).toBeVisible()
  const first = await key.innerText()
  expect(first).toMatch(/^sc_[\w-]+$/)
  expect(copies).toHaveLength(0)
  await action('复制访问密钥').click()
  await expect.poll(() => copies.length).toBe(1)
  expect(copies.pop() === first).toBeTruthy()
  expect(await settings()).not.toHaveProperty('key')
  const noLeaks = async (value: string) => {
    const storage = await page.evaluate(() =>
      JSON.stringify([localStorage, sessionStorage, history.state, location.href]),
    )
    expect(
      [storage, JSON.stringify(await settings()), JSON.stringify(await state())].some((v) =>
        v.includes(value),
      ),
    ).toBe(false)
  }
  await noLeaks(first)
  await action('我已保存').click()
  await expect(key).toHaveCount(0)
  await page.reload()
  await button('对外服务').click()
  await expect(action('更换密钥')).toBeVisible()
  await expect(key).toHaveCount(0)
  await page.setViewportSize({ width: 320, height: 568 })
  await action('复制服务地址').click()
  await expect.poll(() => copies.at(-1)).toBe(base + '/messages')
  // Exercise the displayed payloads against the real loopback service without
  // the browser session cookie, and never execute example strings as shell.
  const client = await request.newContext({ baseURL })
  const headers = (secret: string) => ({ Authorization: 'Bearer ' + secret })
  const post = (path: string, data: object, secret = first) =>
    client.post(entry + path, { headers: headers(secret), data })
  const curlBody = async () => {
    const source = await sample.innerText()
    expect(source).toContain('Bearer $SERVICECAT_KEY')
    expect(source.includes(first)).toBe(false)
    const json = source.match(/-d '([^']+)'/)![1]
    return JSON.parse(json)
  }
  try {
    expect((await client.post(entry + '/messages', { data: { text: '你好' } })).status()).toBe(401)
    const payload = { ...(await curlBody()), requestId: randomUUID() }
    const session = await (await post('/messages', payload)).json()
    expect(session).toMatchObject({ sessionId: expect.stringMatching(/^SC-/), reply: expect.any(String) })
    expect(await (await post('/messages', payload)).json()).toEqual(session)
    await action('MCP').click()
    await expect(dialog.locator('.entry-line code')).toHaveText(base + '/mcp')
    const params = JSON.parse(await sample.innerText())
    expect(params.name).toBe('servicecat_ask')
    const rpc = (id: number, method: string, params: object) =>
      post('/mcp', { jsonrpc: '2.0', id, method, params })
    expect(
      (await (await rpc(1, 'initialize', { protocolVersion: '2025-06-18' })).json()).result.protocolVersion,
    ).toBe('2025-06-18')
    expect((await post('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' })).status()).toBe(202)
    expect((await (await rpc(2, 'tools/call', params)).json()).result.structuredContent.reply).toBeTruthy()
    await action('A2A').click()
    const card = entry + '/.well-known/agent-card.json'
    await expect(dialog.locator('.entry-line code').last()).toHaveText(baseURL + card)
    expect((await client.get(card)).status()).toBe(401)
    const metadata = await (await client.get(card, { headers: headers(first) })).json()
    expect(metadata.supportedInterfaces[0].url).toBe(base + '/a2a')
    const a2a = await (await post('/a2a', await curlBody())).json()
    expect(a2a.result.message.parts[0].text).toBeTruthy()
    await action('OpenAI').click()
    await expect(dialog.locator('.entry-line code').last()).toHaveText('mia')
    const completion = await (await post('/v1/chat/completions', await curlBody())).json()
    expect(completion.choices[0].message.content).toBeTruthy()
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBeTruthy()
    expect(
      (await state()).sessions.filter((s) => s.channel === 'webhook' && s.agentId === 'mia'),
    ).toHaveLength(4)
    const history = await client.get(entry + '/sessions/' + session.sessionId + '/messages', {
      headers: headers(first),
    })
    expect((await history.json()).messages.filter((m: { role: string }) => m.role === 'user')).toHaveLength(1)
    await action('刷新用量').click()
    await expect(dialog.locator('.entry-quota b')).toHaveText(['4 / 1000', '4 / 20000'])
    await action('更换密钥').click()
    await button('确认更换').click()
    await expect(key).toBeVisible()
    const second = await key.innerText()
    expect(second !== first).toBeTruthy()
    await expect(dialog.locator('.entry-quota b')).toHaveText(['4 / 1000', '4 / 20000'])
    expect(copies).toEqual([base + '/messages'])
    expect((await post('/messages', payload)).status()).toBe(401)
    expect((await post('/messages', { text: '继续', sessionId: session.sessionId }, second)).status()).toBe(
      404,
    )
    expect((await post('/messages', payload, second)).ok()).toBeTruthy()
    await noLeaks(second)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await button('对外服务').click()
    await expect(action('关闭服务')).toBeVisible()
    await expect(key).toHaveCount(0)
    await action('关闭服务').click()
    expect((await settings()).enabled).toBe(true)
    await button('确认关闭').click()
    await expect(action('启用服务')).toBeVisible()
    expect((await post('/messages', payload, second)).status()).toBe(401)
    expect((await settings()).enabled).toBe(false)
    const name = '入口运营'
    expect(
      (await page.request.post(api + '/auth/users', { data: { name, password, role: 'operator' } })).status(),
    ).toBe(201)
    expect((await page.request.post(api + '/auth/login', { data: { name, password } })).ok()).toBeTruthy()
    await page.reload()
    await expect(page.getByRole('heading', { name: '能力中心' })).toBeVisible()
    await expect(button('对外服务')).toHaveCount(0)
    expect((await page.request.get(config)).status()).toBe(403)
  } finally {
    await client.dispose()
  }
})
