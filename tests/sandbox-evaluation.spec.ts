import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import type { SandboxEvaluation } from '../sandbox'

const message = '查询订单 SC20260518'
const mismatch = '查询订单 SC20260519'
const question = '你喜欢什么颜色'
const tools = ['stock.available', 'stock.delivery']

async function setup(page: Page, origin: string) {
  const password = randomUUID()
  const slug = 'sandbox-' + password.slice(0, 8)
  const prefix = '/t/' + slug
  const api = prefix + '/api'
  expect((await page.request.post('/api/tenants', { data: { slug, name: '沙盒验收', password } })).ok()).toBe(
    true,
  )
  async function post(path: string, data: unknown) {
    const res = await page.request.post(api + path, { data })
    expect(res.ok(), path + ' ' + res.status()).toBeTruthy()
    return res.json()
  }
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  await post('/auth/login', { name: 'admin', password })
  for (const id of tools) {
    const capability = {
      id,
      name: id,
      kind: 'http',
      description: '',
      risk: 'low',
      enabled: true,
      timeoutMs: 3000,
      method: 'POST',
      url: origin + '/' + id,
    }
    await post('/capabilities', capability)
    await post('/capabilities/test', { capability, input: { text: message }, confirm: true })
  }
  const model = await post('/models', {
    name: '本机计数模型',
    kind: 'chat',
    provider: 'openai',
    model: 'local',
    baseUrl: origin + '/v1',
    active: true,
    stream: false,
  })
  await post('/models/test', model)
  const flowId = 'stock'
  const agentId = 'inspector'
  const nodes = [
    { id: 'start', type: 'trigger', value: '*' },
    ...tools.map((id) => ({ id, type: 'capability', value: id })),
    { id: 'end', type: 'model', value: '汇总查询结果' },
  ]
  await post('/flows', {
    id: flowId,
    name: '库存确认',
    enabled: true,
    nodes: nodes.map((node, i) => ({ ...node, label: node.id, x: 240 * i, y: 20 })),
    edges: nodes.slice(1).map((target, i) => ({ id: 'e' + i, source: nodes[i].id, target: target.id })),
  })
  const base = (await state()).agents[0]
  await post('/agents', {
    ...base,
    id: agentId,
    name: '库存助手',
    modelId: model.id,
    flowId,
    capabilityIds: tools,
  })
  await post('/evaluations', { id: 'miss', text: mismatch, agentId, expected: 'order.cancel' })
  await post('/flows', {
    id: 'chat',
    name: '模型回复',
    enabled: true,
    nodes: [
      { id: 'start', type: 'trigger', value: '*', label: '收到问题', x: 0, y: 20 },
      { id: 'end', type: 'model', value: '回答用户问题', label: '模型回复', x: 240, y: 20 },
    ],
    edges: [{ id: 'answer', source: 'start', target: 'end' }],
  })
  await post('/agents', {
    ...base,
    id: 'chat',
    name: '对话助手',
    modelId: model.id,
    flowId: 'chat',
    capabilityIds: [],
  })
  await post('/evaluations', { id: 'color', text: question, agentId: 'chat', expected: 'unknown' })
  await page.goto(prefix + '/studio#evaluations')
  await page.getByRole('button', { name: '新增用例' }).click()
  const form = page.getByRole('dialog')
  await form.getByLabel('智能体').selectOption(agentId)
  await form.getByLabel('用户输入').fill(message)
  await form.getByLabel('预期意图').selectOption('order.query')
  await form.getByRole('button', { name: '保存用例' }).click()
  await expect(page.locator('.op-example').filter({ hasText: message })).toContainText('未运行')
  return { api, state }
}

test('正式回归仅检查路由，沙盒优先使用两项工具结果，独立对话用例检查模型回复，均不改正式结果', async ({
  page,
}) => {
  const calls: string[] = []
  const peer = createServer((req, res) => {
    calls.push(req.url!)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify(
        req.url === '/v1/chat/completions'
          ? { choices: [{ message: { role: 'assistant', content: '本机模型已连接' } }] }
          : { stock: 900 },
      ),
    )
  }).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  try {
    const { api, state } = await setup(page, 'http://127.0.0.1:' + (peer.address() as AddressInfo).port)
    // The tool and model probes prove all three configured endpoints are reachable.
    expect(calls).toEqual(['/stock.available', '/stock.delivery', '/v1/chat/completions'])
    calls.length = 0
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    let submissions = 0
    page.on('request', (request) => {
      if (request.url().endsWith(api + '/evaluations/run') && request.method() === 'POST') submissions++
    })
    const run = async (name: string) => {
      const pending = page.waitForResponse(
        (r) => r.url().endsWith(api + '/evaluations/run') && r.request().method() === 'POST',
      )
      await button(name).click()
      const response = await pending
      expect(response.ok()).toBeTruthy()
      expect(calls).toEqual([])
      return response
    }
    const regular = await run('运行全部测试')
    expect(regular.request().postDataJSON()).toEqual({
      evaluationVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    const official = await state()
    expect(official.evaluations.find((row) => row.text === message)).toMatchObject({
      passed: true,
      actual: 'order.query',
      at: expect.any(Number),
    })
    expect(official.evaluations.find((row) => row.text === mismatch)?.passed).toBe(false)
    expect(official.evaluations.find((row) => row.text === question)?.passed).toBe(true)
    await button('沙盒评估').click()
    const modal = page.getByRole('dialog', { name: '沙盒评估' })
    const row = modal.getByRole('article').filter({ hasText: message })
    const chat = modal.getByRole('article').filter({ hasText: question })
    const steps = row.locator('.sandbox-evaluation-step')
    const sandbox = async () => {
      const response = await run('运行沙盒评估')
      expect(response.request().postDataJSON()).toHaveProperty('sandbox.tools')
      const list: SandboxEvaluation[] = await response.json()
      await expect(row).toBeVisible()
      return {
        order: list.find((item) => item.text === message)!,
        model: list.find((item) => item.text === question)!,
      }
    }
    const configure = async (id: string, action: string) => {
      await modal.getByLabel('模拟能力').selectOption(id)
      await modal.getByLabel('模拟行为').selectOption(action)
    }
    expect((await sandbox()).order.steps).toMatchObject([{ capabilityId: tools[0], status: 'skipped' }])
    await expect(row).toContainText('缺少模拟结果')
    await expect(row).toContainText('未通过')
    await expect(modal.getByRole('article').filter({ hasText: '找人工客服' })).toContainText('仅检查意图路由')
    await button('返回配置').click()
    await configure(tools[0], 'success')
    const json = modal.getByLabel('模拟返回 JSON')
    await json.fill('{"stock":12}')
    await configure(tools[1], 'failure')
    await modal.getByLabel('模拟错误信息').fill('暂不配送')
    expect((await sandbox()).order.passed).toBe(false)
    await expect(steps).toHaveCount(2)
    await expect(steps.first()).toContainText('"stock": 12')
    await expect(steps.last()).toContainText('沙盒模拟失败 · 暂不配送')
    await button('返回配置').click()
    await configure(tools[1], 'success')
    await json.fill('{"days":3}')
    const incomplete = await sandbox()
    expect(incomplete.order.passed).toBe(true)
    expect(incomplete.order.steps).toHaveLength(2)
    expect(incomplete.model).toMatchObject({
      passed: false,
      actual: 'unknown',
      steps: [{ capabilityId: '$model', status: 'skipped' }],
    })
    await expect(row).toContainText('已通过')
    await expect(chat).toContainText('沙盒未配置模拟模型回复')
    await expect(chat).toContainText('未通过')
    await button('返回配置').click()
    const reply = '我喜欢蓝色。'
    await modal.getByLabel('模拟模型回复').fill(reply)
    await page.setViewportSize({ width: 320, height: 720 })
    const fits = async () =>
      expect(await modal.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await fits()
    const complete = await sandbox()
    expect(complete.order).toMatchObject({
      passed: true,
      actual: 'order.query',
      steps: [
        { capabilityId: tools[0], status: 'simulated', result: { stock: 12 } },
        { capabilityId: tools[1], status: 'simulated', result: { days: 3 } },
      ],
    })
    expect(complete.model).toMatchObject({
      passed: true,
      actual: 'unknown',
      steps: [{ capabilityId: '$model', status: 'simulated', result: reply }],
    })
    await expect(row).toContainText('已通过')
    await expect(steps).toHaveCount(2)
    await expect(steps.nth(1)).toContainText('"days": 3')
    await expect(row).not.toContainText(reply)
    await expect(chat).toContainText(reply)
    await expect(chat).toContainText('已通过')
    await fits()
    await modal.getByLabel('仅看未通过').check()
    await expect(row).toHaveCount(0)
    await expect(chat).toHaveCount(0)
    const miss = modal.getByRole('article').filter({ hasText: mismatch })
    await expect(miss).toContainText('未通过')
    await expect(miss).toContainText('order.cancel')
    await expect(miss).toContainText('order.query')
    await expect(miss.locator('.sandbox-evaluation-step')).toHaveCount(2)
    await expect(miss).not.toContainText(reply)
    await button('返回配置').click()
    await configure(tools[0], 'success')
    await json.fill('{')
    const before = submissions
    await button('运行沙盒评估').click()
    await expect(modal.getByRole('alert')).toContainText('JSON')
    expect(submissions).toBe(before)
    await configure(tools[0], 'timeout')
    expect((await sandbox()).order.passed).toBe(false)
    await expect(steps).toHaveCount(1)
    await expect(steps.first()).toContainText('沙盒模拟超时 · ' + tools[0])
    await modal.getByRole('button', { name: '关闭' }).click()
    await page.reload()
    await expect(button('沙盒评估')).toBeVisible()
    expect(await state()).toEqual(official)
    expect(calls).toEqual([])
  } finally {
    peer.closeAllConnections()
    peer.close()
    await once(peer, 'close')
  }
})
