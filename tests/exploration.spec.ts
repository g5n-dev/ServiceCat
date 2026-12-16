import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import { test, expect } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

test('审批沙箱仅自动探索新任务，可手动重试旧任务，人工决定前保持业务数据不变', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function post(path: string, data: unknown) {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  async function pending(name: string, sandbox = false) {
    const { id } = await post('/sessions', {
      agentId: 'mia',
      channel: 'phone',
      name,
      simulation: sandbox ? { delayMs: 0, fail: false, sandbox: { tools: {} } } : undefined,
    })
    await post('/sessions/' + id + '/messages', { text: '取消订单 SC20260518' })
    const job = (await state()).tasks.find((t) => t.sessionId === id)!
    expect(job.status).toBe('waiting_approval')
    return job
  }
  const requests: { options: { num_predict: number }; messages: unknown[] }[] = []
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  const server = express()
    .use(express.json())
    .post('/api/chat', async (req, res) => {
      const call = requests.push(req.body)
      if (call === 3) await hold
      const proposal = { advice: 'review', rationale: '请核对状态', steps: ['核实订单', '复查'] }
      res.json({
        message: { role: 'assistant', content: call === 1 ? '{}' : JSON.stringify(proposal) },
        done: true,
        prompt_eval_count: 8,
        eval_count: 14,
      })
    })
    .listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('missing port')
    const model = await post('/models', {
      name: '审批回环模型',
      provider: 'ollama',
      model: 'review-test',
      baseUrl: 'http://127.0.0.1:' + addr.port,
      stream: false,
      active: false,
    })
    const old = await pending('原有待审')
    const before = await state()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const card = page.getByRole('region', { name: '沙箱探索' })
    const settings = page.getByRole('dialog', { name: '沙箱探索' })
    const select = (name: string) => page.locator('button.op-jobs').filter({ hasText: name }).click()
    await page.goto(prefix + '/studio#executions/' + old.id)
    await expect(card).toContainText('请先选择探索模型')
    const observer = await page.context().newPage()
    await observer.goto(page.url())
    const otherCard = observer.getByRole('region', { name: '沙箱探索' })
    await expect(otherCard).toContainText('请先选择探索模型')
    await button('沙箱探索').click()
    const auto = settings.getByLabel('自动探索新待审批任务')
    await expect(auto).not.toBeChecked()
    await settings.getByLabel('探索模型').selectOption(model.id)
    await settings.getByLabel('每日调用上限').fill('3')
    await auto.check()
    await settings.getByRole('button', { name: '保存设置' }).click()
    await expect(settings).toHaveCount(0)
    await expect(button('立即探索')).toBeEnabled()
    await expect(otherCard.getByRole('button', { name: '立即探索' })).toBeEnabled()
    expect(requests).toHaveLength(0)
    await button('立即探索').click()
    await expect(card).toContainText('探索失败')
    await expect(otherCard).toContainText('探索失败')
    await button('重新探索').click()
    await expect(card).toContainText('手动探索')
    await expect(card).toContainText('请核对状态')
    await expect(otherCard).toContainText('请核对状态')
    await observer.close()
    await expect(card).toContainText('已在副本中模拟取消订单')
    await expect(card.locator('li')).toHaveText(['核实订单', '复查'])
    await expect(card.getByRole('button', { name: /立即探索|重新探索/ })).toHaveCount(0)
    await pending('沙盒待审', true)
    await select('沙盒待审')
    await expect(card).toHaveCount(0)
    const fresh = await pending('新待审')
    await select('新待审')
    await expect(card).toContainText('正在探索')
    await select('原有待审')
    await expect(card).toContainText('手动探索')
    await select('新待审')
    await expect(card).toContainText('正在探索')
    release()
    await expect(card).toContainText('自动探索')
    await expect(card).toContainText('请核对状态')
    await button('沙箱探索').click()
    await expect(auto).toBeChecked()
    await expect(settings.getByLabel('每日调用上限')).toHaveValue('3')
    await expect(settings).toContainText('今日已用 3')
    await settings.getByRole('button', { name: '取消', exact: true }).click()
    expect(requests).toHaveLength(3)
    for (const request of requests) {
      expect(request.options.num_predict).toBeLessThanOrEqual(512)
      expect(JSON.stringify(request.messages)).not.toMatch(/SC20260518|徐汇区|原有待审|新待审/)
    }
    const after = await state()
    expect(after.orders).toEqual(before.orders)
    for (const job of [old, fresh])
      expect(after.tasks.find((t) => t.id === job.id)).toMatchObject({
        status: 'waiting_approval',
        attempts: 0,
      })
    await button('取消任务').click()
    await button('确认取消任务').click()
    await expect(page.locator('.op-detail')).toContainText('已取消')
    await page.reload()
    await expect(card).toContainText('自动探索')
    await expect(card).toContainText('请核对状态')
    await select('原有待审')
    await button('批准执行').click()
    await button('确认批准执行').click()
    await expect(page.locator('.op-detail')).toContainText('已完成')
    const final = await state()
    expect(final.tasks.find((t) => t.id === fresh.id)).toMatchObject({ status: 'cancelled', attempts: 0 })
    expect(final.tasks.find((t) => t.id === old.id)).toMatchObject({ status: 'completed', attempts: 1 })
    expect(requests).toHaveLength(3)
  } finally {
    release()
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
})

test('空列表可配置沙箱探索，英文暗色窄屏无横向溢出，运营账号看不到入口', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const path = prefix + '/studio#executions'
  await page.goto(path)
  await expect(page.getByRole('button', { name: '导出记录' })).toBeDisabled()
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: '深色', exact: true }).check()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.getByRole('button', { name: 'Sandbox exploration' }).click()
  const dialog = page.getByRole('dialog', { name: 'Sandbox exploration' })
  await expect(dialog).toContainText('512')
  await expect(dialog).not.toContainText(/[\u4e00-\u9fff]/)
  await dialog.getByRole('checkbox').check()
  await expect(dialog.getByRole('button', { name: 'Save settings' })).toBeDisabled()
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.goto('about:blank')
  const account = { name: '运营人员', role: 'operator', password: randomUUID() }
  expect((await page.request.post(prefix + '/api/auth/users', { data: account })).ok()).toBeTruthy()
  expect(
    (
      await page.request.post(prefix + '/api/auth/login', {
        data: { name: account.name, password: account.password },
      })
    ).ok(),
  ).toBeTruthy()
  await page.goto(path)
  await expect(page.locator('.op-page h1')).toBeVisible()
  await expect(page.getByRole('button', { name: /沙箱探索|Sandbox exploration/ })).toHaveCount(0)
})
