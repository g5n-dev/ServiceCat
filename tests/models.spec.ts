import { once } from 'node:events'
import express from 'express'
import { test, expect } from '@playwright/test'
import type { State } from '../shared.ts'

test('模型接入 · 预设校验、发现、测试、保存、切换、编辑保留密钥、发送会话和移除', async ({
  page,
  request,
}) => {
  const secret = 'test-only-servicecat-local-fixture'
  const provider = express().use(express.json())
  const calls: string[] = []
  provider.use((req, res, next) => {
    if (req.get('authorization') !== 'Bearer ' + secret) return res.sendStatus(401)
    calls.push(req.url)
    next()
  })
  provider.get('/v1/models', (_req, res) =>
    res.json({ data: [{ id: 'studio-small' }, { id: 'studio-chat' }] }),
  )
  provider.post('/v1/chat/completions', (req, res) => {
    if (req.body.model !== 'studio-chat') return res.sendStatus(404)
    res.type('text/event-stream')
    res.write('data: {"choices":[{"delta":{"content":"收到会话"}}]}\n\n')
    res.write('data: {"choices":[{"delta":{"content":"测试请求"},"finish_reason":"stop"}]}\n\n')
    res.end('data: {"usage":{"prompt_tokens":31,"completion_tokens":7}}\n\ndata: [DONE]\n\n')
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('无法启动模型测试服务')
  const title = '验收模型' + Date.now()
  const state = async () => (await (await request.get('/api/state')).json()) as State
  const previous = (await state()).models.find((m) => m.kind === 'chat' && m.active)
  let sessionId = ''
  try {
    await page.goto('/studio#models')
    const dialog = page.getByRole('dialog')
    const row = page.locator('.mg-row').filter({ hasText: title })
    const save = dialog.getByRole('button', { name: '保存模型' })
    const probe = dialog.getByRole('button', { name: '测试连接' })
    await page.getByRole('button', { name: '添加模型', exact: true }).click()
    await expect(dialog.getByLabel('模型 ID')).toHaveValue('qwen-plus')
    await dialog.getByLabel('API Key').fill('sk-sp-dummy')
    await expect(save).toBeDisabled()
    await expect(probe).toBeDisabled()
    await dialog.getByLabel('服务商预设').selectOption('自定义服务')
    await dialog.getByLabel('显示名称').fill(title)
    await dialog.getByLabel('服务地址').fill('http://127.0.0.1:' + address.port + '/v1')
    await dialog.getByLabel('API Key').fill(secret)
    await dialog.getByRole('button', { name: '获取列表' }).click()
    await dialog.getByLabel('选择已发现模型').selectOption('studio-chat')
    await expect(dialog.getByLabel('模型 ID')).toHaveValue('studio-chat')
    await probe.click()
    await expect(dialog.getByRole('status')).toContainText('收到会话测试请求')
    await dialog.getByLabel('设为默认对话模型').check()
    await save.click()
    await expect(row.locator('.tag')).toHaveText('默认')
    await row.getByRole('button', { name: '取消默认' }).click()
    await row.getByRole('button', { name: '设为默认' }).click()
    await expect(row.locator('.tag')).toHaveText('默认')
    await page.reload()
    await row.getByRole('button', { name: '编辑 ' + title }).click()
    await expect(dialog.getByLabel('API Key')).toHaveValue('')
    await expect(dialog).toContainText('已加密保存')
    await dialog.getByLabel('显示名称').fill(title + ' · 更新')
    await save.click()
    await expect(row).toContainText('更新')
    await row.getByRole('button', { name: '测试连接' }).click()
    await expect(row.getByRole('status')).toContainText('测试通过')
    const app = await state()
    expect(JSON.stringify(app)).not.toContain(secret)
    const agent = app.agents.find((agent) => agent.enabled && !agent.modelId)!
    const session = await (
      await request.post('/api/sessions', { data: { agentId: agent.id, channel: 'chat' } })
    ).json()
    sessionId = session.id
    const response = await request.post('/api/sessions/' + session.id + '/messages', {
      data: { text: '你好' },
    })
    expect(response.ok()).toBeTruthy()
    const after = await state()
    expect(after.sessions.find((s) => s.id === session.id)?.messages.at(-1)?.text).toBe('收到会话测试请求')
    expect(
      after.events.some(
        (e) => e.sessionId === session.id && e.type === 'model.completed' && e.data.outputTokens === 7,
      ),
    ).toBeTruthy()
    expect(calls.filter((path) => path.endsWith('/chat/completions')).length).toBe(3)
    await row.getByRole('button', { name: /删除/ }).click()
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect(row).toHaveCount(0)
    await page.goto('/studio#billing')
    const usage = page.locator('.ad-quality button').filter({ hasText: 'studio-chat' })
    await expect(usage).toContainText('1 次调用')
    await usage.click()
    await expect(page.locator('.ad-call')).toHaveCount(1)
    await page.reload()
    await expect(usage).toContainText('1 次调用')
  } finally {
    server.closeAllConnections()
    server.close()
    if (sessionId) await request.post('/api/sessions/' + sessionId + '/end', { data: {} })
    for (const m of (await state()).models.filter((m) => m.name.startsWith(title)))
      await request.delete('/api/models/' + m.id)
    if (previous) await request.post('/api/models/' + previous.id + '/activate', { data: {} })
  }
})

test('模型接入 · 真实 Ollama 列表和生成', async ({ page }) => {
  test.skip(process.env.SERVICECAT_TEST_OLLAMA !== '1', '需要本机 Ollama 服务')
  await page.goto('/studio#models')
  await page.getByRole('button', { name: 'Ollama', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '获取列表' }).click()
  await dialog.getByLabel('选择已发现模型').selectOption(process.env.SERVICECAT_TEST_MODEL || 'qwen2.5:0.5b')
  await dialog.getByRole('button', { name: '测试连接' }).click()
  await expect(dialog.getByRole('status')).toContainText('测试通过', { timeout: 30000 })
})
