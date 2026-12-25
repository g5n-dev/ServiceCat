import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'
import type { State } from '../shared'

test('管理员从 A2A 发现、试调、授权和意图映射到会话审批，GET 草稿试调不保存', async ({ page }) => {
  const password = randomUUID()
  const slug = 'connector-' + password.slice(0, 8)
  const prefix = '/t/' + slug
  const api = prefix + '/api'
  const studio = prefix + '/studio'
  const token = randomUUID()
  const name = '商品检索助手'
  const capId = 'partner.lookup'
  const question = '检索特价商品甲'
  const calls: { text: string; id: string; authorized: boolean; version?: string; method: string }[] = []
  const lookups: string[] = []
  const cards: boolean[] = []
  const peer = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    const authorized = req.headers.authorization === 'Bearer ' + token
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') {
      cards.push(authorized)
      res.end(
        JSON.stringify({
          name,
          description: '查询合作商商品',
          skills: [{ id: 'items', name: '商品检索' }],
          supportedInterfaces: [{ protocolVersion: '1.0', protocolBinding: 'JSONRPC', url: origin + '/rpc' }],
        }),
      )
      return
    }
    if (req.method === 'GET' && req.url?.startsWith('/stock/')) {
      lookups.push(req.url)
      res.end(JSON.stringify({ available: 12 }))
      return
    }
    if (req.method !== 'POST' || req.url !== '/rpc') {
      res.writeHead(404).end()
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, method, params } = JSON.parse(body)
    const message = params.message
    calls.push({
      text: message.parts[0].text,
      id: message.messageId,
      authorized,
      method,
      version: String(req.headers['a2a-version']),
    })
    const text = message.parts[0].text === question ? '商品甲有库存' : '试调响应 ' + token
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: { message: { messageId: randomUUID(), role: 'ROLE_AGENT', parts: [{ text }] } },
      }),
    )
  }).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  const origin = 'http://127.0.0.1:' + (peer.address() as AddressInfo).port
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  try {
    expect(
      (await page.request.post('/api/tenants', { data: { slug, name: '接入验证', password } })).status(),
    ).toBe(201)
    expect(
      (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
    ).toBeTruthy()
    const before = (await state()).agents.find((a) => a.id === 'mia')!
    await page.goto(studio + '#capabilities?tab=a2a')
    await button('A2A 接入').click()
    const url = page.getByLabel('A2A 服务地址')
    const key = page.getByLabel('Bearer 令牌')
    await url.fill(origin)
    await key.fill(token)
    await button('发现智能体').click()
    await expect(url).toHaveValue(origin + '/rpc')
    await expect(key).toHaveValue('')
    expect(cards).toEqual([true])
    await expect(page.getByLabel('能力名称')).toHaveValue(name)
    await expect(page.getByLabel('协议版本')).toHaveValue('1.0')
    await page.getByLabel('能力标识').fill(capId)
    await key.fill(token)
    await button('测试能力').click()
    const trial = page.getByRole('dialog', { name: '能力试调' })
    await trial.getByLabel('测试输入').fill(JSON.stringify({ text: '检查线路' }))
    await expect(button('发送测试请求')).toBeDisabled()
    expect(calls).toHaveLength(0)
    await trial.getByLabel('确认执行真实调用').check()
    const response = page.waitForResponse((r) => r.url().endsWith(api + '/capabilities/test'))
    await button('发送测试请求').click()
    await expect(trial.locator('.connector-result')).toContainText('试调响应')
    expect(await (await response).text()).not.toContain(token)
    expect(calls).toEqual([
      { text: '检查线路', id: expect.any(String), authorized: true, version: '1.0', method: 'SendMessage' },
    ])
    expect((await state()).capabilities.some((c) => c.id === capId)).toBe(false)
    await button('返回配置').click()
    await button('保存能力').click()
    await page.getByLabel('选择智能体').selectOption(before.id)
    await button('能力授权').click()
    const access = dialog.getByRole('checkbox', { name: new RegExp(name) })
    await expect(access).not.toBeChecked()
    await access.check()
    await button('保存智能体').click()
    await button('绑定意图').click()
    await expect(page.getByLabel('映射能力')).toHaveValue(capId)
    await page.getByLabel('意图名称').fill('检索合作商商品')
    await page.getByLabel('意图标识').fill('product.lookup')
    await dialog.getByLabel('关键词').fill('检索特价')
    await button('保存意图').click()
    await expect(button('绑定意图')).toBeVisible()
    const configured = await state()
    expect(configured.capabilities.find((c) => c.id === capId)).toMatchObject({
      kind: 'a2a',
      a2aVersion: '1.0',
      url: origin + '/rpc',
      hasSecret: true,
    })
    expect(configured.agents.find((a) => a.id === before.id)?.capabilityIds).toEqual([
      ...before.capabilityIds,
      capId,
    ])
    expect(JSON.stringify(configured)).not.toContain(token)
    await page.goto(studio + '#sessions')
    await button('新建会话').click()
    await dialog.getByLabel('接待智能体').selectOption(before.id)
    await dialog.getByLabel('访客名称').fill('接入验收')
    await button('开始会话').click()
    await expect(page.locator('.conversation-head h2')).toHaveText('接入验收')
    await page.locator('.composer textarea').fill(question)
    await button('发送').click()
    const approval = page.locator('.approve').filter({ hasText: name })
    await approval.getByRole('button', { name: '查看任务' }).click()
    await button('批准执行').click()
    await expect(dialog).toContainText(question)
    expect(calls).toHaveLength(1)
    await button('确认批准执行').click()
    await expect(page.locator('.op-detail')).toContainText('商品甲有库存')
    const final = await state()
    const jobs = final.tasks.filter((t) => t.capabilityId === capId)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ status: 'completed', attempts: 1, result: { text: '商品甲有库存' } })
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual({
      text: question,
      id: jobs[0].id,
      authorized: true,
      version: '1.0',
      method: 'SendMessage',
    })
    expect(JSON.stringify(final)).not.toContain(token)
    await page.goto(studio + '#capabilities')
    await button('HTTP 接入').click()
    await page.getByLabel('请求地址').fill(origin + '/stock/{{orderId}}')
    await button('测试能力').click()
    await trial.getByLabel('测试输入').fill(JSON.stringify({ orderId: 'X/Y' }))
    await button('发送测试请求').click()
    await expect(trial.locator('.connector-result')).toContainText('12')
    expect(lookups).toEqual(['/stock/X%2FY'])
    expect((await state()).capabilities).toEqual(configured.capabilities)
  } finally {
    peer.closeAllConnections()
    peer.close()
    await once(peer, 'close')
  }
})

test('MCP 从发现工具到 Schema 校验、确认试调和保存，试调不落库', async ({ page }) => {
  const password = randomUUID()
  const slug = 'mcp-' + password.slice(0, 8)
  const prefix = '/t/' + slug
  const api = prefix + '/api'
  const token = randomUUID()
  const capId = 'merchant.lookup'
  const tool = 'lookup_order'
  const inputSchema = {
    type: 'object',
    required: ['orderId', 'text'],
    properties: {
      orderId: { type: 'string', pattern: '^SC[0-9]+$' },
      text: { type: 'string' },
      address: { type: 'string' },
    },
    additionalProperties: false,
  }
  const methods: string[] = []
  const invocations: unknown[] = []
  const protocolVersion = '2025-06-18'
  let session = ''
  const peer = createServer(async (req, res) => {
    if (req.url !== '/mcp' || req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(403).end()
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, method, params } = JSON.parse(body)
    methods.push(method)
    const rpc = (result: unknown) =>
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (method === 'initialize') {
      session = randomUUID()
      res.setHeader('MCP-Session-Id', session)
      rpc({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1.0' } })
      return
    }
    if (
      req.headers['mcp-session-id'] !== session ||
      req.headers['mcp-protocol-version'] !== protocolVersion
    ) {
      res.writeHead(400).end()
      return
    }
    if (method === 'notifications/initialized') res.writeHead(202).end()
    else if (method === 'tools/list')
      rpc(
        params.cursor === 'next'
          ? { tools: [{ name: tool, description: '按编号查询商家订单', inputSchema }] }
          : { tools: [{ name: 'other', inputSchema: { type: 'object' } }], nextCursor: 'next' },
      )
    else if (method === 'tools/call') {
      invocations.push(params)
      rpc({ structuredContent: { text: '商家已接单', echo: 'Bearer ' + token } })
    } else res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  const url = 'http://127.0.0.1:' + (peer.address() as AddressInfo).port + '/mcp'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  try {
    expect(
      (await page.request.post('/api/tenants', { data: { slug, name: 'MCP 验收', password } })).status(),
    ).toBe(201)
    expect(
      (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
    ).toBeTruthy()
    await page.setViewportSize({ width: 390, height: 700 })
    await page.goto(prefix + '/studio#capabilities?tab=mcp')
    await button('MCP 接入').click()
    await page.getByLabel('MCP 服务地址').fill(url)
    await page.getByLabel('Bearer 令牌').fill(token)
    await button('发现工具').click()
    await expect(button('下一页工具')).toBeVisible()
    const discovery = ['initialize', 'notifications/initialized', 'tools/list']
    expect(methods).toEqual(discovery)
    await button('下一页工具').click()
    await page.getByLabel('选择工具', { exact: true }).selectOption(tool)
    await expect(page.getByLabel('选择工具', { exact: true }).locator('option')).toHaveCount(2)
    discovery.push('tools/list')
    expect(methods).toEqual(discovery)
    await expect(page.getByLabel('能力名称')).toHaveValue(tool)
    await expect(page.getByLabel('工具名称')).toHaveValue(tool)
    await expect(page.getByLabel('业务描述')).toHaveValue('按编号查询商家订单')
    await page.getByLabel('能力标识').fill(capId)
    const body = { orderId: '{{orderId}}', text: '{{text}}' }
    expect(JSON.parse(await page.getByLabel('工具参数').inputValue())).toEqual(body)
    expect(JSON.parse(await page.getByLabel('输入 Schema').inputValue())).toEqual(inputSchema)
    await button('测试能力').click()
    const trial = page.getByRole('dialog', { name: '能力试调' })
    const input = trial.getByLabel('测试输入')
    const confirm = trial.getByLabel('确认执行真实调用')
    const send = button('发送测试请求')
    const message = '核对订单 "甲"'
    await input.fill(JSON.stringify({ orderId: 'invalid', text: message }))
    await expect(send).toBeDisabled()
    await confirm.check()
    await send.click()
    await expect(trial.getByRole('alert')).toContainText('Schema')
    expect(methods).toEqual(discovery)
    const values = { orderId: 'SC1234', text: message }
    await input.fill(JSON.stringify({ ...values, address: '不应转发' }))
    await expect(send).toBeDisabled()
    await confirm.check()
    const result = page.waitForResponse((r) => r.url().endsWith(api + '/capabilities/test'))
    await send.click()
    await expect(trial.locator('.connector-result')).toContainText('商家已接单')
    expect(await (await result).text()).not.toContain(token)
    expect(methods).toEqual([...discovery, 'initialize', 'notifications/initialized', 'tools/call'])
    expect(invocations).toEqual([{ name: tool, arguments: values }])
    expect((await state()).capabilities.some((c) => c.id === capId)).toBe(false)
    await button('返回配置').click()
    await button('保存能力').click()
    await expect(page.locator('button.st-cap').filter({ hasText: capId })).toBeVisible()
    const saved = await state()
    const cap = saved.capabilities.find((c) => c.id === capId)!
    expect(cap).toMatchObject({ kind: 'mcp', name: tool, tool, url, hasSecret: true })
    expect(JSON.parse(cap.schema!)).toEqual(inputSchema)
    expect(JSON.parse(cap.body!)).toEqual(body)
    expect(JSON.stringify(saved)).not.toContain(token)
    expect(invocations).toHaveLength(1)
  } finally {
    peer.closeAllConnections()
    peer.close()
    await once(peer, 'close')
  }
})
