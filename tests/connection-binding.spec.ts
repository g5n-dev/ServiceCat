import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { expect, test, type Page } from '@playwright/test'
import express from 'express'
import type { Connection, State } from '../shared'

async function workspace(page: Page) {
  const password = randomUUID()
  const slug = 'binding-' + randomUUID().slice(0, 8)
  const root = '/t/' + slug
  const api = root + '/api'
  const created = await page.request.post('/api/tenants', { data: { slug, name: '连接器验收', password } })
  expect(created.status()).toBe(201)
  expect(
    (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
  ).toBeTruthy()
  const configure = async (data: Connection) => {
    const response = await page.request.post(api + '/connections', { data })
    expect(response.ok(), await response.text()).toBeTruthy()
  }
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const editor = page.getByRole('dialog', { name: /^(注册|配置)能力$/ })
  const select = editor.getByLabel('连接器', { exact: true })
  const trial = page.getByRole('dialog', { name: '能力试调' })
  const probe = async (connectionId: string | undefined, expected: string, confirm = false) => {
    await button('测试能力').click()
    await trial.getByLabel('测试输入').fill(JSON.stringify({ orderId: 'SC-19', text: '试调文本' }))
    if (confirm) await trial.getByLabel('确认执行真实调用').check()
    const response = page.waitForResponse((r) => r.url().endsWith(api + '/capabilities/test'))
    await button('发送测试请求').click()
    const result = await response
    const { capability } = result.request().postDataJSON()
    expect(capability.connectionId).toBe(connectionId)
    expect(capability).not.toHaveProperty('secret')
    expect(result.ok(), await result.text()).toBeTruthy()
    await expect(trial.locator('.connector-result')).toContainText(expected)
    await button('返回配置').click()
  }
  const save = async (id: string) => {
    await button('保存能力').click()
    await expect(editor).toHaveCount(0)
    const row = page.locator('button.st-cap').filter({ hasText: id })
    await expect(row).toBeVisible()
    return row
  }
  return { url: root + '/studio#capabilities', configure, button, editor, select, probe, save, state }
}

test('HTTP 能力绑定只存相对路径，更换连接器与解除绑定均不转发旧令牌', async ({ page }) => {
  const app = express()
  const calls: string[] = []
  const key = randomUUID()
  const password = randomUUID()
  const auth = 'Basic ' + Buffer.from('store:' + password).toString('base64')
  app.get('/store/lookup/:id', (req, res) => {
    calls.push(req.originalUrl)
    if (req.get('X-Store-Key') !== key || req.get('Authorization')) return res.sendStatus(403)
    res.json({ message: '已使用门店请求头' })
  })
  app.get('/warehouse/count', (req, res) => {
    calls.push(req.originalUrl)
    if (req.get('Authorization') !== auth || req.get('X-Store-Key')) return res.sendStatus(403)
    res.json({ message: '已使用仓库账号' })
  })
  app.get('/standalone', (req, res) => {
    calls.push(req.originalUrl)
    if (req.get('Authorization') || req.get('X-Store-Key')) return res.sendStatus(403)
    res.json({ message: '独立调用' })
  })
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('本机服务未启动')
    const host = 'http://127.0.0.1:' + address.port
    const ui = await workspace(page)
    const { configure, editor, button, select, state } = ui
    const store: Connection = {
      id: 'store',
      name: '门店系统',
      kind: 'http',
      url: host + '/store',
      enabled: true,
      auth: 'header',
      header: 'X-Store-Key',
      secret: key,
    }
    await configure(store)
    await configure({
      id: 'warehouse',
      name: '仓库系统',
      kind: 'http',
      url: host + '/warehouse/',
      enabled: true,
      auth: 'basic',
      username: 'store',
      secret: password,
    })
    await page.goto(ui.url)
    const id = 'store.lookup'
    const path = '/lookup/{{orderId}}?view=brief'
    const relative = editor.getByLabel('相对路径')
    const token = editor.getByLabel('Bearer 令牌')
    await button('HTTP 接入').click()
    await expect(select).toHaveValue('')
    await editor.getByLabel('能力名称').fill('门店查询')
    await editor.getByLabel('能力标识').fill(id)
    await editor.getByLabel('请求地址').fill(host + '/standalone')
    await token.fill('fixture-saved')
    const row = await ui.save(id)
    const saved = async () => (await state()).capabilities.find((c) => c.id === id)!
    await row.click()
    await token.fill('fixture-draft')
    await select.selectOption('store')
    await expect(token).toHaveCount(0)
    await relative.fill(host + '/standalone')
    await button('测试能力').click()
    await expect(editor.getByRole('alert')).toContainText('相对路径')
    expect(calls).toEqual([])
    await relative.fill(path)
    await select.selectOption('')
    await expect(token).toBeEmpty()
    await expect(editor.getByLabel('请求地址')).toHaveValue(host + '/standalone')
    await button('测试能力').click()
    await expect(editor.getByRole('alert')).toContainText('重新填写或清除已存令牌')
    expect(calls).toEqual([])
    await select.selectOption('store')
    await expect(relative).toHaveValue(path)
    await ui.probe('store', '已使用门店请求头')
    expect(await saved()).toMatchObject({ url: host + '/standalone', hasSecret: true })
    await ui.save(id)
    expect(await saved()).toMatchObject({ connectionId: 'store', url: path, hasSecret: false })
    await page.reload()
    await row.click()
    await expect(select).toHaveValue('store')
    await expect(relative).toHaveValue(path)
    await button('测试能力').click()
    const trial = page.getByRole('dialog', { name: '能力试调' })
    await expect(trial.locator('.connector-target')).toContainText(store.url + path)
    await trial.getByRole('checkbox', { name: '使用沙盒' }).check()
    await trial.getByLabel('模拟行为').selectOption('success')
    await trial.getByLabel('模拟返回 JSON').fill('{"message":"模拟库存"}')
    const simulation = page.waitForResponse((r) => r.url().endsWith('/api/capabilities/test'))
    await button('运行沙盒试调').click()
    expect(await (await simulation).json()).toMatchObject({ sandbox: true, result: { message: '模拟库存' } })
    await expect(trial.locator('.connector-result')).toContainText('模拟库存')
    await button('返回配置').click()
    expect(calls).toEqual(['/store/lookup/SC-19?view=brief'])
    await configure({ ...store, enabled: false, secret: undefined })
    await expect(button('测试能力')).toBeDisabled()
    await expect(button('保存能力')).toBeDisabled()
    await select.selectOption('warehouse')
    await relative.fill('count')
    await ui.probe('warehouse', '已使用仓库账号')
    await ui.save(id)
    expect(await saved()).toMatchObject({ connectionId: 'warehouse', url: 'count' })
    await row.click()
    await select.selectOption('')
    await editor.getByLabel('请求地址').fill(host + '/standalone')
    await ui.probe(undefined, '独立调用')
    await ui.save(id)
    expect(await saved()).not.toHaveProperty('connectionId')
    expect(calls).toEqual(['/store/lookup/SC-19?view=brief', '/warehouse/count', '/standalone'])
    const snapshot = JSON.stringify(await state())
    for (const secret of [key, password, auth, 'fixture-draft', 'fixture-saved'])
      expect(snapshot).not.toContain(secret)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('MCP 与 A2A 分协议绑定及发现，试调使用固定端点，卡片不得替换地址', async ({ page }) => {
  const app = express().use(express.json())
  const token = randomUUID()
  const methods: string[] = []
  app.post('/mcp', (req, res) => {
    if (req.get('Authorization') !== 'Bearer ' + token) return res.sendStatus(403)
    const { method, id, params } = req.body
    methods.push(method)
    const rpc = (result: object) => res.json({ jsonrpc: '2.0', id, result })
    if (method === 'initialize')
      return rpc({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'store', version: '1.0' },
      })
    if (method === 'notifications/initialized') return res.sendStatus(202)
    if (method === 'tools/list') return rpc({ tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] })
    if (method === 'tools/call' && params.name === 'lookup')
      return rpc({ structuredContent: { text: '商家检索成功' } })
    res.sendStatus(400)
  })
  const cards: string[] = []
  const calls: string[] = []
  app.get(['/agent', '/old'], (req, res) => {
    if (req.get('Authorization')) return res.sendStatus(403)
    cards.push(req.path)
    res.json({
      name: '商家助手',
      description: '商家报价查询',
      skills: [{ id: 'quote', name: '报价' }],
      supportedInterfaces: [
        { protocolVersion: '1.0', protocolBinding: 'JSONRPC', url: 'http://' + req.get('Host') + '/agent' },
      ],
    })
  })
  app.post('/agent', (req, res) => {
    if (req.get('Authorization')) return res.sendStatus(403)
    calls.push(req.body.params.message.parts[0].text)
    res.json({
      jsonrpc: '2.0',
      id: req.body.id,
      result: { message: { messageId: randomUUID(), role: 'ROLE_AGENT', parts: [{ text: '报价查询成功' }] } },
    })
  })
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('本机服务未启动')
    const host = 'http://127.0.0.1:' + address.port
    const ui = await workspace(page)
    const { configure, button, editor, select, state } = ui
    await configure({
      id: 'remote',
      name: '远程工具',
      kind: 'mcp',
      auth: 'bearer',
      secret: token,
      url: host + '/mcp',
      enabled: true,
    })
    for (const id of ['agent', 'old'])
      await configure({ id, name: id, kind: 'a2a', auth: 'none', url: host + '/' + id, enabled: true })
    await page.setViewportSize({ width: 390, height: 780 })
    await page.goto(ui.url)
    await button('MCP 接入').click()
    await editor.getByLabel('能力标识').fill('shop.lookup')
    await expect(select.locator('option')).toHaveCount(2)
    await select.selectOption('remote')
    await expect(editor.getByLabel('MCP 服务地址')).not.toBeEditable()
    await expect(editor.getByLabel('Bearer 令牌')).toHaveCount(0)
    await button('发现工具').click()
    await editor.getByLabel('选择工具', { exact: true }).selectOption('lookup')
    await ui.probe('remote', '商家检索成功', true)
    await ui.save('shop.lookup')
    expect(methods).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'initialize',
      'notifications/initialized',
      'tools/call',
    ])
    await button('A2A 接入').click()
    await editor.getByLabel('能力标识').fill('shop.quote')
    await expect(select.locator('option')).toHaveCount(3)
    await select.selectOption('old')
    await button('发现智能体').click()
    await expect(editor.getByRole('alert')).toContainText('连接器')
    const url = editor.getByLabel('A2A 服务地址')
    await expect(url).not.toBeEditable()
    await expect(url).toHaveValue(host + '/old')
    await select.selectOption('agent')
    await button('发现智能体').click()
    await expect(editor.getByLabel('能力名称')).toHaveValue('商家助手')
    await ui.probe('agent', '报价查询成功', true)
    await ui.save('shop.quote')
    const saved = await state()
    expect(saved.capabilities.find((c) => c.id === 'shop.lookup')).toMatchObject({
      kind: 'mcp',
      connectionId: 'remote',
      tool: 'lookup',
      url: '',
      hasSecret: false,
    })
    expect(saved.capabilities.find((c) => c.id === 'shop.quote')).toMatchObject({
      kind: 'a2a',
      connectionId: 'agent',
      url: '',
      hasSecret: false,
    })
    expect(JSON.stringify(saved)).not.toContain(token)
    expect(cards).toEqual(['/old', '/agent'])
    expect(calls).toEqual(['试调文本'])
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
