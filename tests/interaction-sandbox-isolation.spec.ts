import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { expect, test as base, type Locator, type Page } from '@playwright/test'
import express from 'express'
import type { SandboxEvaluation } from '../sandbox'
import type { State } from '../shared'

const cap = 'partner.stock'
const query = '请查北辰库存'
const question = '你喜欢什么颜色'
const stock = '/store/stock'
const chat = '/v1/chat/completions'

type Workspace = {
  studio: string
  state: () => Promise<State>
  calls: string[]
  aborted: string[]
  release: () => void
}

// Hold the real connector open until the test has observed the other tab.
// No fixed delay, interception of browser requests or remote model is needed.
const test = base.extend<{ workspace: Workspace }>({
  workspace: async ({ page }, use) => {
    const calls: string[] = []
    const aborted: string[] = []
    const key = randomUUID()
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const app = express()
    app.use(async (req, res) => {
      calls.push(req.originalUrl)
      if (req.path === chat && req.method === 'POST' && !req.get('X-Store-Key')) {
        res.json({
          choices: [{ message: { role: 'assistant', content: '模型回答蓝色' }, finish_reason: 'stop' }],
        })
        return
      }
      if (req.method !== 'GET' || req.get('X-Store-Key') !== key) return res.sendStatus(403)
      res.on('close', () => {
        if (!res.writableEnded) aborted.push(req.path)
      })
      await hold
      if (!res.destroyed) res.json({ message: '接口回复 ' + req.path })
    })
    const server = app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('本机计数服务未启动')
      const host = 'http://127.0.0.1:' + address.port
      const slug = 'isol-' + randomUUID().slice(0, 8)
      const password = randomUUID()
      const root = '/t/' + slug
      const api = root + '/api/'
      const state = async (): Promise<State> => (await page.request.get(api + 'state')).json()
      const post = async (path: string, data: object) => {
        const response = await page.request.post(api + path, { data })
        expect(response.ok(), await response.text()).toBeTruthy()
      }
      const created = await page.request.post('/api/tenants', { data: { name: '隔离验证', slug, password } })
      expect(created.status()).toBe(201)
      await post('auth/login', { name: 'admin', password })
      await post('connections', {
        id: 'store',
        name: '门店连接',
        kind: 'http',
        url: host + '/store',
        enabled: true,
        auth: 'header',
        header: 'X-Store-Key',
        secret: key,
      })
      const common = { id: cap, name: '北辰库存', enabled: true, risk: 'low' }
      await post('capabilities', {
        ...common,
        description: '查询库存',
        kind: 'http',
        method: 'GET',
        connectionId: 'store',
        url: '/stock',
        body: '{}',
        timeoutMs: 15000,
      })
      const agent = (await state()).agents[0]
      await post('agents', { ...agent, capabilityIds: [...agent.capabilityIds, cap] })
      await post('rules', { ...common, type: cap, keywords: ['北辰库存'], capabilityId: cap, priority: 100 })
      await post('models', {
        name: '本机模型',
        model: 'local',
        baseUrl: host + '/v1',
        provider: 'openai',
        stream: false,
      })
      await post('evaluations', { id: 'stock', text: query, agentId: agent.id, expected: cap })
      await post('evaluations', { id: 'color', text: question, agentId: agent.id, expected: 'unknown' })
      await use({ studio: root + '/studio#', state, calls, aborted, release })
    } finally {
      release()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  },
})

const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })

test('同租户双页并行沙盒评估，成功和失败结果、模型回复与正式记录互不覆盖', async ({ page, workspace }) => {
  const { studio, state, calls } = workspace
  const other = await page.context().newPage()
  const before = await state()
  const evaluate = async (tab: Page, ok: boolean) => {
    await tab.goto(studio + 'evaluations')
    await button(tab, '沙盒评估').click()
    const dialog = tab.getByRole('dialog', { name: '沙盒评估' })
    const value = ok ? '{"stock":29}' : '拒绝访问库存'
    const model = ok ? '模拟回答黄色' : '模拟回答绿色'
    const field = dialog.getByLabel(ok ? '模拟返回 JSON' : '模拟错误信息')
    await dialog.getByLabel('模拟能力').selectOption(cap)
    await dialog.getByLabel('模拟行为').selectOption(ok ? 'success' : 'failure')
    await field.fill(value)
    await dialog.getByLabel('模拟模型回复').fill(model)
    return async () => {
      const pending = tab.waitForResponse((r) => r.url().endsWith('/api/evaluations/run'))
      await button(dialog, '运行沙盒评估').click()
      const response = await pending
      expect(response.ok()).toBeTruthy()
      const rows: SandboxEvaluation[] = await response.json()
      const tool = rows.find((row) => row.id === 'stock')
      expect(tool?.passed).toBe(ok)
      expect(tool?.steps).toEqual([
        ok
          ? { capabilityId: cap, status: 'simulated', result: { stock: 29 } }
          : { capabilityId: cap, status: 'failed', error: '沙盒模拟失败 · ' + value },
      ])
      expect(rows.find((row) => row.id === 'color')?.steps).toEqual([
        { capabilityId: '$model', status: 'simulated', result: model },
      ])
      const row = (text: string) => dialog.getByRole('article').filter({ hasText: text })
      await expect(row(query)).toContainText(ok ? '"stock": 29' : value)
      await expect(row(question)).toContainText(model)
      await button(dialog, '返回配置').click()
      await expect(field).toHaveValue(value)
      await expect(dialog.getByLabel('模拟模型回复')).toHaveValue(model)
    }
  }
  const runs = await Promise.all([evaluate(page, true), evaluate(other, false)])
  await Promise.all(runs.map((run) => run()))
  expect(await state()).toEqual(before)
  expect(calls).toEqual([])
})

async function simulator(tab: Page, studio: string, mock: boolean) {
  await tab.goto(studio + 'simulator')
  const voice = tab.locator('.voice-page')
  await button(voice, '关闭自动朗读').click()
  if (mock) {
    await button(voice, '交互设置').click()
    const settings = tab.getByRole('dialog', { name: '交互设置' })
    await settings.getByLabel('使用沙盒').check()
    await settings.getByLabel('模拟能力').selectOption(cap)
    await settings.getByLabel('模拟行为').selectOption('success')
    await settings.getByLabel('模拟返回 JSON').fill('{"message":"模拟库存 42 件"}')
    await settings.getByLabel('模拟模型回复').fill('模拟回答橙色')
    await button(settings, '完成').click()
  }
  const send = async (input: string) => {
    await voice.getByPlaceholder('也可以输入文字与智能体对话').fill(input)
    await button(voice, '发送文字').click()
  }
  return { send, reply: voice.locator('.caption.assistant').last() }
}

test('同一智能体实际请求等待期间，沙盒可独立完成工具和模型回复，回执按会话隔离', async ({
  page,
  workspace,
}) => {
  const { studio, state, calls, release } = workspace
  const second = await page.context().newPage()
  const [live, mock] = await Promise.all([simulator(page, studio, false), simulator(second, studio, true)])
  await live.send(query)
  await expect.poll(() => calls).toEqual([stock])
  await mock.send(query)
  await expect(mock.reply).toContainText('模拟库存 42 件')
  await mock.send(question)
  await expect(mock.reply).toContainText('模拟回答橙色')
  expect(calls).toEqual([stock])
  release()
  await expect(live.reply).toContainText('接口回复 ' + stock)
  await live.send(question)
  await expect(live.reply).toContainText('模型回答蓝色')
  await expect(mock.reply).toContainText('模拟回答橙色')
  expect(calls).toEqual([stock, chat])
  const { sessions, tasks } = await state()
  expect(sessions).toHaveLength(2)
  expect(tasks).toHaveLength(2)
  for (const simulated of [true, false]) {
    const session = sessions.find((s) => !!s.simulation?.sandbox === simulated)!
    const task = tasks.find((t) => t.sessionId === session.id)
    expect(!!task?.sandbox).toBe(simulated)
    expect(task).toMatchObject({
      capabilityId: cap,
      status: 'completed',
      result: { message: simulated ? '模拟库存 42 件' : '接口回复 ' + stock },
    })
  }
})

async function trial(tab: Page, studio: string, draft?: string) {
  await tab.goto(studio + 'capabilities')
  await tab.locator('button.st-cap').filter({ hasText: cap }).click()
  const editor = tab.getByRole('dialog', { name: '配置能力' })
  const path = editor.getByLabel('相对路径')
  await expect(path).toHaveValue('/stock')
  if (draft) await path.fill(draft)
  await button(editor, '测试能力').click()
  const dialog = tab.getByRole('dialog', { name: '能力试调' })
  await expect(dialog.locator('.connector-target')).toContainText('/store' + (draft || '/stock'))
  return dialog
}

test('共享连接器双页试调，真实草稿进行时锁定操作，另一页切出沙盒只发送自己的相对路径', async ({
  page,
  workspace,
}) => {
  const { studio, calls, state, release } = workspace
  const other = await page.context().newPage()
  const [live, mock] = await Promise.all([trial(page, studio, '/north'), trial(other, studio, '/south')])
  await button(live, '发送测试请求').click()
  await expect.poll(() => calls).toEqual(['/store/north'])
  await page.keyboard.press('Escape')
  await expect(button(live, '正在试调…')).toBeDisabled()
  await expect(live.getByLabel('使用沙盒')).toBeDisabled()
  await expect(button(live, '返回配置')).toBeDisabled()
  await mock.getByLabel('使用沙盒').check()
  await mock.getByLabel('模拟行为').selectOption('success')
  await mock.getByLabel('模拟返回 JSON').fill('{"receipt":"南区模拟回执"}')
  await button(mock, '运行沙盒试调').click()
  await expect(mock.getByRole('status')).toContainText('南区模拟回执')
  expect(calls).toEqual(['/store/north'])
  await mock.getByLabel('使用沙盒').uncheck()
  await expect(mock.getByRole('status')).toHaveCount(0)
  await button(mock, '发送测试请求').click()
  await expect.poll(() => calls).toEqual(['/store/north', '/store/south'])
  release()
  await expect(live.getByRole('status')).toContainText('接口回复 /store/north')
  await expect(mock.getByRole('status')).toContainText('接口回复 /store/south')
  await page.keyboard.press('Escape')
  await expect(live).toHaveCount(0)
  const editor = page.getByRole('dialog', { name: '配置能力' })
  await expect(editor.getByLabel('相对路径')).toHaveValue('/north')
  await page.keyboard.press('Escape')
  await expect(editor).toHaveCount(0)
  expect((await state()).capabilities.find((c) => c.id === cap)).toMatchObject({
    url: '/stock',
    connectionId: 'store',
  })
  expect(calls).toEqual(['/store/north', '/store/south'])
})

test('关闭进行中的试调页面只中止对应请求，另一个页面仍能使用原配置完成调用', async ({ page, workspace }) => {
  const { studio, calls, aborted, release } = workspace
  const other = await page.context().newPage()
  const [active, closing] = await Promise.all([trial(page, studio), trial(other, studio, '/discard')])
  await button(active, '发送测试请求').click()
  await expect.poll(() => calls).toEqual([stock])
  await button(closing, '发送测试请求').click()
  await expect.poll(() => calls).toEqual([stock, '/store/discard'])
  await other.close()
  await expect.poll(() => aborted).toEqual(['/store/discard'])
  release()
  await expect(active.getByRole('status')).toContainText('接口回复 ' + stock)
  expect(aborted).toEqual(['/store/discard'])
  expect(calls).toEqual([stock, '/store/discard'])
})
