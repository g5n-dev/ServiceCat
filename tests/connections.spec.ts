import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'

async function workspace(page: Page) {
  const password = randomUUID()
  const slug = 'connections-' + password.slice(0, 8)
  const prefix = '/t/' + slug
  const api = prefix + '/api'
  expect(
    (await page.request.post('/api/tenants', { data: { slug, name: '连接器验收', password } })).ok(),
  ).toBeTruthy()
  expect(
    (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
  ).toBeTruthy()
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const modal = page.getByRole('dialog')
  const label = (name: string) => modal.getByLabel(name)
  const open = async () => {
    await page.goto(prefix + '/studio#capabilities')
    await button('管理连接器').click()
  }
  await open()
  await expect(modal).toContainText('暂无连接器')
  await button('新增连接器').click()
  async function save(status = 200) {
    const pending = page.waitForResponse(
      (r) => r.url().endsWith(api + '/connections') && r.request().method() === 'POST',
    )
    await button('保存连接器').click()
    const response = await pending
    expect(response.status()).toBe(status)
    if (status === 200) await expect(modal).toHaveAccessibleName('管理连接器')
    return response.json()
  }
  return { api, button, modal, label, state, save }
}

test('管理员轮换连接器凭据、切换认证并清除，真实本地 HTTP 请求只携带当前凭据', async ({ page }) => {
  const received: unknown[] = []
  const peer = createServer((req, res) => {
    received.push([req.url, req.headers.authorization, req.headers['x-site-key']])
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
  }).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  try {
    const { api, button, modal, label, state, save } = await workspace(page)
    const base = 'http://127.0.0.1:' + (peer.address() as AddressInfo).port + '/api'
    const [first, rotated, password, key] = Array.from({ length: 4 }, () => randomUUID())
    const edit = () => button('编辑 库存服务').click()
    await label('连接器名称').fill('库存服务')
    await label('HTTP 基地址').fill(base)
    await label('认证方式').selectOption('bearer')
    await label('Bearer 令牌').fill(first)
    const { id } = await save()
    await expect(modal).toContainText('已配置凭证')
    const capability = {
      id: 'probe',
      name: '探测',
      description: '',
      kind: 'http',
      connectionId: id,
      method: 'POST',
      url: 'check',
      risk: 'low',
      enabled: true,
      timeoutMs: 3000,
    }
    // Verify the server actually applies the currently saved credentials.
    async function probe(auth?: string, custom?: string) {
      const current = await state()
      for (const value of [first, rotated, password, key])
        expect(JSON.stringify(current)).not.toContain(value)
      expect(current.connections?.[0]).not.toHaveProperty('secret')
      expect(current.connections?.[0].hasSecret).toBe(!!(auth || custom))
      const res = await page.request.post(api + '/capabilities/test', {
        data: { capability, input: {}, confirm: true },
      })
      expect(res.ok()).toBeTruthy()
      expect(received.splice(0)).toEqual([['/api/check', auth, custom]])
    }
    await probe('Bearer ' + first)
    await page.reload()
    await button('管理连接器').click()
    await edit()
    await expect(label('Bearer 令牌')).toHaveValue('')
    await label('连接器名称').fill('库存服务（正式）')
    await save()
    await probe('Bearer ' + first)
    await button('编辑 库存服务（正式）').click()
    await label('连接器名称').fill('库存服务')
    await label('Bearer 令牌').fill(rotated)
    await label('HTTP 基地址').fill(base + '/v2')
    await expect(label('Bearer 令牌')).toHaveValue('')
    await expect(button('保存连接器')).toBeDisabled()
    await label('HTTP 基地址').fill(base)
    await label('Bearer 令牌').fill(rotated)
    await save()
    await probe('Bearer ' + rotated)
    await edit()
    await label('认证方式').selectOption('basic')
    await label('用户名').fill('inventory')
    await expect(button('保存连接器')).toBeDisabled()
    await label('密码').fill(password)
    await save()
    await probe('Basic ' + Buffer.from('inventory:' + password).toString('base64'))
    await edit()
    await label('用户名').fill('another')
    await expect(button('保存连接器')).toBeDisabled()
    await label('认证方式').selectOption('header')
    await label('请求头名称').fill('Authorization')
    await label('请求头值').fill(key)
    await save(400)
    await expect(modal.getByRole('alert')).toContainText('保留请求头')
    await label('请求头名称').fill('X-Site-Key')
    await expect(label('请求头值')).toHaveValue('')
    await label('请求头值').fill(key)
    await save()
    await probe(undefined, key)
    await edit()
    await modal.getByRole('switch', { name: '清除已存凭据' }).click()
    await expect(label('认证方式')).toHaveValue('none')
    await save()
    await expect(modal).not.toContainText('已配置凭证')
    await page.reload()
    await button('管理连接器').click()
    await expect(modal).toContainText('无需认证')
    await probe()
  } finally {
    peer.closeAllConnections()
    peer.close()
    await once(peer, 'close')
  }
})

test('窄屏管理 MCP 与 A2A 端点，显示引用、停用和重新启用，解除关联后才可删除', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 })
  const { api, button, modal, label, state, save } = await workspace(page)
  const origin = new URL(page.url()).origin
  const edit = () => button('编辑 工具服务').click()
  const fits = async () =>
    expect(await modal.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await label('连接器名称').fill('工具服务')
  await label('连接协议').selectOption('a2a')
  await label('A2A 服务地址').fill(origin + '/a2a')
  const { id } = await save()
  await expect(modal).toContainText('A2A')
  await edit()
  await label('连接协议').selectOption('mcp')
  await label('MCP 服务地址').fill(origin + '/mcp')
  await fits()
  await save()
  await expect(modal).toContainText('MCP')
  for (const tool of ['stock', 'price']) {
    const data = {
      id: tool,
      tool,
      name: tool,
      description: '',
      kind: 'mcp',
      connectionId: id,
      risk: 'low',
      enabled: true,
      timeoutMs: 3000,
    }
    expect((await page.request.post(api + '/capabilities', { data })).ok()).toBeTruthy()
  }
  await expect(modal).toContainText('关联能力 2')
  await fits()
  await edit()
  await expect(modal).toContainText('stock')
  await expect(modal).toContainText('price')
  await expect(label('连接协议')).toBeDisabled()
  await expect(button('删除')).toHaveCount(0)
  await modal.getByRole('switch', { name: '启用连接器' }).click()
  await save()
  await expect(modal).toContainText('已停用')
  const disabled = await state()
  const capability = disabled.capabilities.find((cap) => cap.connectionId === id)
  const blocked = await page.request.post(api + '/capabilities/test', {
    data: { capability, input: {}, confirm: true },
  })
  expect(blocked.status()).toBe(400)
  expect((await blocked.json()).error).toContain('停用')
  await edit()
  await modal.getByRole('switch', { name: '启用连接器' }).click()
  await save()
  await expect(modal).toContainText('已启用')
  for (const tool of ['stock', 'price'])
    expect((await page.request.delete(api + '/capabilities/' + tool)).ok()).toBeTruthy()
  await expect(modal).toContainText('关联能力 0')
  await edit()
  await fits()
  page.once('dialog', (d) => d.dismiss())
  await button('删除').click()
  expect((await state()).connections).toHaveLength(1)
  page.once('dialog', (d) => d.accept())
  const deleted = page.waitForResponse(
    (r) => r.url().endsWith(api + '/connections/' + id) && r.request().method() === 'DELETE',
  )
  await button('删除').click()
  expect((await deleted).ok()).toBeTruthy()
  await expect(modal).toContainText('暂无连接器')
  await page.reload()
  await button('管理连接器').click()
  await expect(modal).toContainText('暂无连接器')
  expect((await state()).connections).toEqual([])
})
