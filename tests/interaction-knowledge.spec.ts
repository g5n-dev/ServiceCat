import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, test, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
const query = '满多少包邮'
const old = '本店订单满 299 元免运费。'
const current = '本店订单满 129 元免运费。'

async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const post = async (path: string, data: object) => {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  async function publish(id: string, title: string, content: string, paused: boolean) {
    const r = await page.request.put(api + '/knowledge/tenant/documents/' + id, {
      data: {
        title,
        keywords: ['免运费'],
        content,
        publish: true,
        ...(paused && {
          pauseWhenDue: true,
          reviewAfterDays: 5,
          sourceUpdatedAt: Date.now() - 12 * 86400000,
        }),
      },
    })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  async function flow(template: string, connector = false) {
    const nodes = [
      { id: 'trigger', type: 'trigger', value: 'knowledge.query' },
      { id: 'lookup', type: 'capability', value: 'knowledge.query' },
      ...(connector ? [{ id: 'region', type: 'capability', value: cap }] : []),
      { id: 'answer', type: 'reply', value: template },
    ]
    await post('/flows', {
      id: 'delivery',
      name: '配送',
      enabled: true,
      nodes: nodes.map((n, i) => ({ ...n, label: n.id, x: i * 240, y: 0 })),
      edges: nodes.slice(1).map((n, i) => ({ id: 'line' + i, source: nodes[i].id, target: n.id })),
    })
    const agent = (await state()).agents[0]
    await post('/agents', {
      ...agent,
      flowId: 'delivery',
      capabilityIds: connector ? [...new Set([...agent.capabilityIds, cap])] : agent.capabilityIds,
    })
  }
  return { prefix, state, post, publish, flow }
}

const cap = 'ship.read'
const mock = '模拟区域可达。'
async function configure(settings: Locator) {
  await settings.getByLabel('模拟能力').selectOption(cap)
  await settings.getByLabel('模拟行为').selectOption('success')
  await settings.getByLabel('模拟返回 JSON').fill(JSON.stringify({ message: mock }))
}

async function sandbox(page: Page, prefix: string, connector = false) {
  await page.goto(prefix + '/studio#simulator')
  const voice = page.locator('.voice-page')
  await button(voice, '关闭自动朗读').click()
  await button(voice, '交互设置').click()
  const settings = page.getByRole('dialog', { name: '交互设置' })
  await settings.getByLabel('使用沙盒').check()
  if (connector) await configure(settings)
  await button(settings, '完成').click()
  const send = async (text: string) => {
    await voice.getByPlaceholder('也可以输入文字与智能体对话').fill(text)
    await button(voice, '发送文字').click()
  }
  return { send, answers: voice.locator('.caption.assistant') }
}

test('别名同时命中生效和暂停条款，沙盒与访客一样不能拿旧话术冒充新来源', async ({ page }) => {
  const { prefix, state, flow, publish } = await setup(page)
  await publish('prior', '旧配送说明', old, true)
  await publish('active', '现行配送说明', current, false)
  await flow(old)
  await page.goto(prefix + '/studio#knowledge')
  await button(page.locator('.kb-tabs'), '检索测试').click()
  await page.getByLabel('模拟问题').fill(query)
  await button(page, '检索').click()
  const summary = page.locator('.kb-search-summary')
  await expect(summary).toContainText('按别名匹配 · 免运费')
  await expect(summary).toContainText('已暂停召回 · 1')
  await expect(page.locator('.kb-hit')).toContainText(current)
  await expect(page.locator('.kb-test')).not.toContainText(old)
  const guest = await page.context().newPage()
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  await guest.getByLabel('输入消息').fill(query)
  await button(guest, '发送').click()
  const live = guest.locator('.portal-turn.assistant')
  await expect(live).toContainText(current)
  await expect(live).not.toContainText(old)
  const { send, answers } = await sandbox(page, prefix)
  await send(query)
  await expect(answers.last()).toContainText(/129|299/)
  const final = await state()
  const session = final.sessions.find((s) => s.simulation?.sandbox)!
  expect(final.tasks.find((t) => t.sessionId === session.id)?.result).toMatchObject({
    message: current,
    documentId: 'active',
  })
  expect(session.messages.at(-1)).toMatchObject({
    text: current,
    source: { scope: 'tenant', title: '现行配送说明' },
  })
  await expect(answers.last()).toContainText(current)
  await expect(answers.last()).not.toContainText(old)
})

test('知识流程末步调用连接器，评估和沙盒只用模拟值，访客不会收到已暂停的话术或工具回退值', async ({
  page,
}) => {
  const { prefix, state, post, publish, flow } = await setup(page)
  await publish('prior', '旧配送说明', old, true)
  await publish('active', '现行配送说明', current, false)
  const live = '本地区域可达。'
  let external = live
  const calls: string[] = []
  const server = createServer((req, res) => {
    calls.push(req.url!)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ message: external }))
  }).listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('计数服务未启动')
    await post('/connections', {
      id: 'ship',
      name: '配送',
      kind: 'http',
      url: 'http://127.0.0.1:' + address.port,
      enabled: true,
      auth: 'none',
    })
    await post('/capabilities', {
      id: cap,
      name: '查区域',
      description: '',
      kind: 'http',
      method: 'GET',
      connectionId: 'ship',
      url: '/range',
      risk: 'low',
      enabled: true,
      timeoutMs: 3000,
    })
    await flow(old, true)
    await post('/evaluations', { id: 'shipping', text: query, agentId: 'mia', expected: 'knowledge.query' })
    await page.goto(prefix + '/studio#evaluations')
    await button(page, '沙盒评估').click()
    const modal = page.getByRole('dialog', { name: '沙盒评估' })
    await configure(modal)
    await button(modal, '运行沙盒评估').click()
    const row = modal.getByRole('article').filter({ hasText: query })
    await expect(row).toContainText('已通过')
    await expect(row.locator('.sandbox-evaluation-step')).toContainText(mock)
    const { send, answers } = await sandbox(page, prefix, true)
    await send(query)
    await expect(answers.last()).toContainText(mock)
    await expect(answers.last()).not.toContainText(old)
    expect(calls).toEqual([])
    const guest = await page.context().newPage()
    await guest.goto(prefix + '/chat')
    await button(guest, '以访客身份咨询').click()
    const ask = async (n: number, expected: string) => {
      await guest.getByLabel('输入消息').fill(query)
      await button(guest, '发送').click()
      const reply = guest.locator('.portal-turn.assistant').nth(n)
      await expect(reply).toContainText(expected)
      await expect(reply).not.toContainText(old)
      const route = '/range?' + new URLSearchParams({ text: query, intent: 'knowledge.query' })
      expect(calls).toEqual(Array(n + 1).fill(route))
      const task = (await state()).tasks.find((t) => t.capabilityId === cap && !t.sandbox)
      expect(task).toMatchObject({ status: 'completed', result: { message: external } })
    }
    await ask(0, live)
    external = old
    await ask(1, '暂时无法确认')
    const vip = '会员专区订单满 299 元免运费。'
    await flow(vip, true)
    await ask(2, vip)
    await flow('查询结果为{{result}}', true)
    await ask(3, '暂时无法确认')
    external = live
    await ask(4, '查询结果为' + live)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
