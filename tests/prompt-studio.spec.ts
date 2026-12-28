import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import type { PromptProfile } from '../quality'
import type { State } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function addAgent(request: APIRequestContext, modelId = '') {
  const id = 'script-' + randomUUID()
  const agent = {
    id,
    name: '调优助手 ' + id.slice(-6),
    description: '',
    knowledge: '',
    prompt: '请根据服务记录回答。',
    enabled: true,
    modelId,
    capabilityIds: ['human.transfer', 'order.query'],
  }
  const response = await request.post('/api/agents', { data: agent })
  expect(response.ok()).toBeTruthy()
  return {
    ...agent,
    url: '/studio#quality/' + id + '?tab=scripts',
    root: '/api/quality/prompts/' + id,
    profile: async (): Promise<PromptProfile> => (await request.get('/api/quality/prompts/' + id)).json(),
    remove: () => request.delete('/api/agents/' + id),
  }
}

test('发布核对 · 两处改动分别标记，提交不挤动按钮，取消后保留编辑', async ({ page, request }) => {
  const agent = await addAgent(request)
  let resume!: () => void
  const pending = new Promise<void>((r) => (resume = r))
  try {
    await page.goto(agent.url)
    const system = page.getByRole('textbox', { name: '系统提示词' })
    await system.fill('请根据订单记录回复。')
    await button(page, '发布').click()
    const dialog = page.getByRole('dialog', { name: '发布提示词与话术' })
    await expect(dialog.locator('mark[data-diff=before]')).toHaveText(['服务', '答'])
    await expect(dialog.locator('mark[data-diff=after]')).toHaveText(['订单', '复'])
    await page.keyboard.press('Escape')
    await expect(system).toHaveValue('请根据订单记录回复。')
    await button(page, '发布').click()
    await page.route('**/quality/prompts/*/publish', async (route) => {
      await pending
      await route.continue()
    })
    const submit = button(page, '确认发布')
    await submit.hover()
    await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
    const bounds = await submit.boundingBox()
    await submit.click()
    await expect(submit).toBeDisabled()
    await expect(submit).toHaveAttribute('aria-busy', 'true')
    expect(await submit.boundingBox()).toEqual(bounds)
    resume()
    await expect(dialog).toHaveCount(0)
    expect((await agent.profile()).live.prompt).toBe('请根据订单记录回复。')
  } finally {
    resume()
    await agent.remove()
  }
})

test('话术校验、变量插入、离线对比、草稿、发布与历史恢复', async ({ page, request }) => {
  const agent = await addAgent(request)
  try {
    await page.goto(agent.url)
    const system = page.getByRole('textbox', { name: '系统提示词' })
    const phrase = page.getByRole('textbox', { name: '编辑话术' })
    await expect(system).toHaveValue(agent.prompt)
    await system.fill('请用两句简短的话回答。')
    await expect(page.locator('.ps-scenes button')).toHaveCount(10)
    await button(page, '等待承接').click()
    await expect(page.getByText(/正式回复后隐藏/)).toBeVisible()
    await expect(button(page, '{reason}')).toHaveCount(0)
    await phrase.fill('{customer}，请稍等。')
    await button(page, '{agent}').click()
    await expect(page.locator('.ps-sample.is-draft')).toContainText('顾客，请稍等。' + agent.name)
    await button(page, '等待审批').click()
    await phrase.fill('请等待人工审批')
    await expect(page.getByRole('alert')).toContainText('{reason}')
    await expect(button(page, '发布')).toBeDisabled()
    await button(page, '{reason}').click()
    await expect(phrase).toHaveValue('请等待人工审批{reason}')
    await button(page, '补充信息').click()
    await phrase.fill('请补充信息，{customer}。{reason}')
    await button(page, '问候语').click()
    await phrase.fill('欢迎，{invalid}')
    await expect(page.getByRole('alert')).toContainText('变量不可用')
    await phrase.fill('欢迎，')
    await button(page, '{customer}').click()
    await expect(page.locator('.ps-sample.is-draft')).toContainText('欢迎，顾客')
    await button(page, '保存草稿').click()
    await expect(page.locator('.ps-status')).toContainText('已存草稿')
    expect((await agent.profile()).live.prompt).toBe(agent.prompt)
    await page.reload()
    await expect(phrase).toHaveValue('欢迎，{customer}')
    await button(page, '发布').click()
    await expect(page.getByRole('dialog')).toContainText('请用两句简短的话回答。')
    await page.getByLabel('版本说明').fill('测试版本说明')
    await button(page, '确认发布').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('.ps-sample:not(.is-draft)')).toContainText('欢迎，顾客')
    const published = await agent.profile()
    expect(published.live.prompt).toBe('请用两句简短的话回答。')
    expect(published.live.phrases.waiting).toBe('{customer}，请稍等。{agent}')
    expect(published.draft).toBeUndefined()
    expect(published.history[0].prompt).toBe(agent.prompt)
    await button(page, '历史版本').click()
    await expect(page.getByRole('dialog')).toContainText('测试版本说明')
    await button(page, '对比并恢复').click()
    await button(page, '恢复为草稿').click()
    await expect(system).toHaveValue(agent.prompt)
    const restored = await agent.profile()
    expect(restored.draft?.prompt).toBe(agent.prompt)
    expect(restored.live.prompt).toBe(published.live.prompt)
    // A draft restore must not change the response served to a real conversation.
    const started = await request.post('/api/sessions', {
      data: { agentId: agent.id, name: '林先生', channel: 'chat' },
    })
    expect(started.ok()).toBeTruthy()
    const session = await started.json()
    try {
      const sent = await request.post('/api/sessions/' + session.id + '/messages', {
        data: { text: '帮我查订单' },
      })
      expect(sent.ok()).toBeTruthy()
      const history = await page.context().newPage()
      try {
        await history.goto('/studio#sessions/' + session.id)
        await expect(history.locator('.transcript')).toContainText('请补充信息，林先生。')
        await expect(history.locator('.transcript')).toContainText('订单号')
      } finally {
        await history.close()
      }
    } finally {
      await request.post('/api/sessions/' + session.id + '/end', { data: {} })
    }
    await system.fill('切换智能体前未保存的修改')
    await page.getByLabel('选择智能体').selectOption('mia')
    await expect(page).toHaveURL(/#quality\/mia\?tab=scripts$/)
    await page.goBack()
    await expect(system).toHaveValue('切换智能体前未保存的修改')
    await page.setViewportSize({ width: 375, height: 780 })
    expect(await page.locator('.ps-page').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy()
    await button(page, '外观与语言').click()
    await page.getByText('English', { exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('heading', { name: 'Prompts & replies' })).toBeVisible()
    await expect(button(page, 'Save draft')).toBeVisible()
    await expect(button(page, 'Hold message')).toBeVisible()
    await expect(page.getByRole('textbox', { name: 'System prompt' })).toHaveValue('切换智能体前未保存的修改')
    expect(await page.locator('.ps-page').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy()
  } finally {
    await agent.remove()
  }
})

test('并发修改不覆盖本地编辑，核对版本后可继续保存', async ({ page, request }) => {
  const agent = await addAgent(request)
  try {
    const original = await agent.profile()
    await page.goto(agent.url)
    const system = page.getByRole('textbox', { name: '系统提示词' })
    await system.fill('本地修改')
    const other = await request.post(agent.root + '/draft', {
      data: { ...original.live, revision: original.revision, prompt: '另一位运营修改' },
    })
    expect(other.ok()).toBeTruthy()
    await button(page, '保存草稿').click()
    await button(page, '查看差异').click()
    await expect(page.getByRole('dialog')).toContainText('另一位运营修改')
    await button(page, '保留本地编辑').click()
    await expect(system).toHaveValue('本地修改')
    await button(page, '保存草稿').click()
    await expect(page.locator('.ps-status')).toContainText('已存草稿')
    expect((await agent.profile()).draft?.prompt).toBe('本地修改')
  } finally {
    await agent.remove()
  }
})

test('模型对比由用户明确发起，向本地兼容接口分别提交线上与草稿系统提示词', async ({ page, request }) => {
  const app = express(),
    calls: { role: string; content: string }[][] = []
  app.use(express.json())
  const reports = [
    { prompt_tokens: 13, completion_tokens: 6 },
    { prompt_tokens: 13, completion_tokens: 6 },
    { completion_tokens: 4 },
    { total_tokens: 35 },
    undefined,
    { prompt_tokens: 0, completion_tokens: 0 },
  ]
  app.post('/v1/chat/completions', (req, res) => {
    calls.push(req.body.messages)
    res.json({
      choices: [{ message: { role: 'assistant', content: '本地答复 ' + calls.length } }],
      usage: reports.shift(),
    })
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let agent: Awaited<ReturnType<typeof addAgent>> | undefined,
    model = ''
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('本地模型服务未启动')
    const response = await request.post('/api/models', {
      data: {
        name: '调优对比' + Date.now(),
        model: 'reply-comparison',
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
        provider: 'openai',
        kind: 'chat',
        stream: false,
        active: false,
      },
    })
    expect(response.ok()).toBeTruthy()
    model = (await response.json()).id
    agent = await addAgent(request, model)
    await page.goto(agent.url)
    const system = page.getByRole('textbox', { name: '系统提示词' })
    await system.fill('调整后的测试提示词')
    await expect(page.locator('.ps-sample')).toHaveCount(2)
    await button(page, '模型对比').click()
    await page.getByLabel('客户问题').fill('请介绍退货政策')
    expect(calls).toHaveLength(0)
    await button(page, '调用模型对比').click()
    await expect(page.locator('.ps-sample.is-draft')).toContainText('本地答复 2')
    const usage = page.locator('.ps-sample > small')
    await expect(usage).toHaveText([
      'Token · 输入 13 · 输出 6 · 总计 19',
      'Token · 输入 13 · 输出 6 · 总计 19',
    ])
    expect(calls).toHaveLength(2)
    expect(calls[0][0].content).toContain(agent.prompt)
    expect(calls[1][0].content).toContain('调整后的测试提示词')
    expect(calls.map((c) => c.at(-1)?.content)).toEqual(['请介绍退货政策', '请介绍退货政策'])
    await system.fill('进一步修改')
    await expect(page.locator('.ps-sample')).toHaveCount(0)
    expect(calls).toHaveLength(2)
    await button(page, '调用模型对比').click()
    await expect(usage).toHaveText([
      /^Token · 输入 ≈ [\d,]+ · 输出 4 · 总计 ≈ [\d,]+$/,
      /^Token · 输入 ≈ [\d,]+ · 输出 ≈ [\d,]+ · 总计 35$/,
    ])
    const numbers = async (index: number) =>
      (await usage.nth(index).innerText()).replaceAll(',', '').match(/\d+/g)!.map(Number)
    for (const index of [0, 1]) {
      const [input, output, total] = await numbers(index)
      expect(input + output).toBe(total)
    }
    await expect(page.locator('.ps-sample.is-draft')).toContainText(
      '总量由模型上报，输入和输出按本地估算比例拆分',
    )
    await button(page, '调用模型对比').click()
    await expect(usage).toHaveText([
      /^Token · 输入 ≈ [\d,]+ · 输出 ≈ [\d,]+ · 总计 ≈ [\d,]+$/,
      'Token · 输入 0 · 输出 0 · 总计 0',
    ])
    const [input, output, total] = await numbers(0)
    expect(input).toBeGreaterThan(0)
    expect(output).toBeGreaterThan(0)
    expect(total).toBe(input + output)
    await expect(page.locator('.ps-sample.is-draft')).not.toContainText('≈')
    expect(calls).toHaveLength(6)
  } finally {
    if (agent) await agent.remove()
    if (model) await request.delete('/api/models/' + model)
    server.closeAllConnections()
    server.close()
  }
})

test('等待承接超过两秒才展示个性化话术，正式回复后消失且不写入消息记录', async ({ page, request }) => {
  const agent = await addAgent(request)
  let id = ''
  try {
    const initial = await agent.profile()
    const waiting = '{customer}，{agent} 正在核实本次订单。'
    const publication = await request.post(agent.root + '/publish', {
      data: {
        revision: initial.revision,
        prompt: initial.live.prompt,
        phrases: { ...initial.live.phrases, waiting },
      },
    })
    expect(publication.ok()).toBeTruthy()
    const started = await request.post('/api/sessions', {
      data: {
        agentId: agent.id,
        name: '林凡',
        channel: 'chat',
        simulation: { delayMs: 3500, fail: false },
      },
    })
    expect(started.ok()).toBeTruthy()
    id = (await started.json()).id
    const inspect = async () =>
      ((await (await request.get('/api/state')).json()) as State).sessions.find((s) => s.id === id)!
    const line = '林凡，' + agent.name + ' 正在核实本次订单。'
    await page.goto('/studio#sessions/' + id)
    const field = page.locator('.composer textarea')
    const log = page.locator('.transcript')
    const query = '请帮我查订单 SC20260519'
    await field.fill(query)
    const at = Date.now()
    await button(page, '发送').click()
    await expect(log).toContainText(query)
    await expect(log).not.toContainText(line)
    await expect(log).toContainText(line)
    expect(Date.now() - at).toBeGreaterThanOrEqual(1900)
    const processing = await inspect()
    expect(processing.messages.map((m) => m.text)).toEqual([query])
    expect(processing.pendingReply?.text).toBe(line)
    await expect(log).toContainText('已发货')
    await expect(log).not.toContainText(line)
    const done = await inspect()
    expect(done.pendingReply).toBeUndefined()
    expect(done.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(done.messages.some((m) => m.text.includes(line))).toBe(false)
  } finally {
    if (id) await request.post('/api/sessions/' + id + '/end', { data: {} })
    await agent.remove()
  }
})
