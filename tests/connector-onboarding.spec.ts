import { test, expect } from '@playwright/test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

test('注册能力、授权指定智能体并绑定多个意图，沙盒试聊由用户发送且不访问外部服务', async ({ page }) => {
  const hits: string[] = []
  const peer = createServer((req, res) => {
    hits.push(req.url!)
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"message":"不应访问真实服务"}')
  }).listen(0, '127.0.0.1')
  try {
    await once(peer, 'listening')
    const address = peer.address()
    if (!address || typeof address === 'string') throw Error('测试服务未启动')
    const host = 'http://127.0.0.1:' + address.port
    const { prefix } = await newWorkspace(page)
    const base = prefix + '/api/'
    const state = async (): Promise<State> => (await page.request.get(base + 'state')).json()
    const setup = async (path: string, data: object) => {
      const response = await page.request.post(base + path, { data })
      expect(response.ok(), await response.text()).toBe(true)
    }
    const agent = { ...(await state()).agents[0], name: '北区客服', id: 'north' }
    await setup('agents', agent)
    // The selected tool must survive the handoff even if it is not first.
    await setup('capabilities', {
      id: 'other',
      name: '另一项能力',
      kind: 'http',
      method: 'GET',
      enabled: true,
      description: '',
      risk: 'low',
      timeoutMs: 3000,
      url: host + '/other',
    })
    await setup('models', {
      name: '对话服务',
      model: 'test',
      baseUrl: host + '/v1',
      provider: 'openai',
      stream: false,
    })
    const secret = randomUUID()
    const connector = {
      id: 'warehouse',
      name: '仓库服务',
      kind: 'http',
      url: host,
      auth: 'bearer',
      enabled: true,
    }
    await setup('connections', { ...connector, secret })
    const cap = 'stock.check'
    await page.goto(prefix + '/studio#capabilities')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const dialog = page.getByRole('dialog')
    const guide = page.locator('.connector-next')
    const trial = button('沙盒试聊')
    const choose = guide.getByLabel('选择智能体')
    const intent = guide.getByLabel('试聊意图')
    await button('HTTP 接入').click()
    await dialog.getByLabel('能力名称').fill('仓库盘点')
    await dialog.getByLabel('能力标识').fill(cap)
    await dialog.getByLabel('连接器', { exact: true }).selectOption(connector.id)
    await dialog.getByLabel('相对路径').fill('/stock')
    await button('保存能力').click()
    await choose.selectOption(agent.id)
    await expect(guide.getByRole('status')).toContainText('授权')
    await expect(trial).toBeDisabled()
    await button('能力授权').click()
    await dialog.getByRole('checkbox', { name: /仓库盘点/ }).check()
    await button('保存智能体').click()
    await expect(choose).toHaveValue(agent.id)
    await expect(guide.getByRole('status')).toContainText('绑定意图')
    await expect(trial).toBeDisabled()
    for (const [name, type, words] of [
      ['网点存量', 'stock.local', '网点余量'],
      ['分仓盘点', 'stock.branch', '分仓库存，分仓预留'],
    ]) {
      await button('绑定意图').click()
      await expect(dialog.getByLabel('映射能力')).toHaveValue(cap)
      await dialog.getByLabel('意图名称').fill(name)
      await dialog.getByLabel('意图标识').fill(type)
      await dialog.getByLabel('关键词').fill(words)
      await button('保存意图').click()
      await expect(trial).toBeEnabled()
    }
    const mapped = (await state()).rules.find((r) => r.type === 'stock.branch')!
    await intent.selectOption(mapped.id)
    await choose.selectOption('mia')
    await expect(trial).toBeDisabled()
    await choose.selectOption(agent.id)
    await expect(trial).toBeEnabled()
    await setup('connections', { ...connector, enabled: false })
    await expect(guide.getByRole('status')).toContainText('连接器已停用')
    await expect(trial).toBeDisabled()
    await setup('connections', connector)
    await expect(trial).toBeEnabled()
    const config = await state()
    const authorized = config.agents.find((a) => a.id === agent.id)!
    await setup('agents', { ...authorized, enabled: false })
    await expect(guide.getByRole('status')).toContainText('智能体已停用')
    await expect(trial).toBeDisabled()
    await setup('agents', authorized)
    await expect(trial).toBeEnabled()
    const tool = config.capabilities.find((c) => c.id === cap)!
    await setup('capabilities', { ...tool, enabled: false })
    await expect(guide.getByRole('status')).toContainText('能力已停用')
    await expect(trial).toBeDisabled()
    await guide.getByRole('button', { name: '配置能力' }).click()
    await dialog.getByRole('switch', { name: '启用能力' }).click()
    await button('保存能力').click()
    await expect(trial).toBeEnabled()
    await setup('rules', { ...mapped, enabled: false })
    await expect(guide.getByRole('status')).toContainText('原意图已失效')
    await expect(trial).toBeDisabled()
    await setup('rules', mapped)
    await expect(trial).toBeEnabled()
    await page.setViewportSize({ width: 360, height: 740 })
    expect(await guide.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await trial.click()
    await expect(page).toHaveURL(prefix + '/studio#simulator?tab=voice')
    await expect(button('下一次会话 · 沙盒')).toBeVisible()
    await expect(button('开启自动朗读')).toBeVisible()
    await expect(page.getByPlaceholder('也可以输入文字与智能体对话')).toHaveValue('分仓库存')
    await button('交互设置').click()
    await expect(dialog.getByLabel('接待智能体')).toHaveValue(agent.id)
    await expect(dialog.getByLabel('使用沙盒')).toBeChecked()
    await expect(dialog.getByLabel('模拟能力')).toHaveValue(cap)
    await expect(dialog.getByLabel('模拟行为')).toHaveValue('success')
    await expect(dialog.getByLabel('模拟返回 JSON')).toHaveValue(/沙盒返回示例/)
    await dialog.getByLabel('模拟行为').selectOption('missing')
    await expect(dialog.getByLabel('模拟能力')).toHaveValue(cap)
    await dialog.getByLabel('模拟行为').selectOption('success')
    await expect(dialog.getByLabel('模拟返回 JSON')).toHaveValue(/沙盒返回示例/)
    await button('完成').click()
    expect((await state()).sessions).toHaveLength(0)
    expect(hits).toEqual([])
    await page.setViewportSize({ width: 1280, height: 850 })
    await button('发送文字').click()
    await expect(page.locator('.caption.assistant').last()).toContainText('沙盒返回示例')
    const snapshot = await state()
    expect(snapshot.sessions).toMatchObject([
      { agentId: agent.id, simulation: { sandbox: { tools: { [cap]: { kind: 'success' } } } } },
    ])
    expect(snapshot.tasks).toMatchObject([{ capabilityId: cap, status: 'completed', sandbox: true }])
    expect(JSON.stringify(snapshot)).not.toContain(secret)
    expect(hits).toEqual([])
    await page.goBack()
    await expect(choose).toHaveValue(agent.id)
    await expect(intent).toHaveValue(mapped.id)
    await expect(trial).toBeEnabled()
    await button('外观与语言').click()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.keyboard.press('Escape')
    await expect(button('Try in sandbox')).toBeEnabled()
    await expect(guide.getByLabel('Intent to test')).toHaveValue(mapped.id)
    await page.setViewportSize({ width: 320, height: 700 })
    expect(await guide.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  } finally {
    peer.closeAllConnections()
    await new Promise<void>((resolve) => peer.close(() => resolve()))
  }
})

test('直达能力配置保存后保留分类，直接启用已绑定的意图，无需新建重复规则', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/'
  const snapshot = await page.request.get(api + 'state')
  const state: State = await snapshot.json()
  const cap = 'stock.lookup'
  const setup = async (path: string, data: object) => {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), await response.text()).toBe(true)
  }
  await setup('capabilities', {
    id: cap,
    name: '查询余量',
    kind: 'http',
    method: 'GET',
    enabled: true,
    description: '',
    risk: 'low',
    timeoutMs: 3000,
    url: new URL('/stock', snapshot.url()).href,
  })
  const agent = state.agents[0]
  await setup('agents', { ...agent, capabilityIds: [...agent.capabilityIds, cap] })
  await setup('rules', {
    id: 'rule.stock',
    type: 'stock.query',
    name: '储备量查询',
    enabled: false,
    keywords: ['查询储备'],
    priority: 50,
    risk: 'low',
    capabilityId: cap,
  })
  await page.goto(prefix + '/studio#capabilities/' + cap + '?tab=http')
  const dialog = page.getByRole('dialog')
  const guide = page.locator('.connector-next')
  const trial = guide.getByRole('button', { name: '沙盒试聊' })
  await dialog.getByRole('button', { name: '保存能力' }).click()
  await expect(page).toHaveURL(prefix + '/studio#capabilities?tab=http')
  await expect(guide.getByRole('status')).toContainText('请启用已绑定的意图')
  await expect(trial).toBeDisabled()
  await guide.getByRole('button', { name: '编辑意图' }).click()
  await expect(dialog.getByLabel('意图名称')).toHaveValue('储备量查询')
  await dialog.getByRole('switch', { name: '启用意图' }).click()
  await dialog.getByRole('button', { name: '保存意图' }).click()
  await expect(trial).toBeEnabled()
  await expect(guide.getByLabel('试聊意图')).toHaveValue('rule.stock')
  const after: State = await (await page.request.get(api + 'state')).json()
  expect(after.rules.filter((r) => r.capabilityId === cap)).toMatchObject([
    { id: 'rule.stock', enabled: true },
  ])
  expect(after.sessions).toHaveLength(0)
})
