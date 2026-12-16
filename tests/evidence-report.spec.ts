import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { expect, test, type Page } from '@playwright/test'
import express from 'express'
import type { EvidenceReport } from '../evidence'

async function tenant(page: Page) {
  const password = randomUUID(),
    slug = 'scan-' + password.slice(0, 8)
  const base = '/t/' + slug,
    api = base + '/api',
    route = base + '/studio#evaluations?tab=evidence'
  expect(
    (await page.request.post('/api/tenants', { data: { slug, name: '跨源联测', password } })).ok(),
  ).toBeTruthy()
  const post = async (path: string, data: unknown) => {
    const result = await page.request.post(api + path, { data })
    expect(result.ok()).toBeTruthy()
    return result.json()
  }
  await post('/auth/login', { name: 'admin', password })
  const report = async (): Promise<EvidenceReport> =>
    (await page.request.get(api + '/evidence/report?run=A&other=B')).json()
  return { post, report, route }
}
test('跨批次 AI 仅在确认范围后调用，人工确认才重算，交换后可撤销，移动端可查依据', async ({ page }) => {
  const { route, post, report } = await tenant(page)
  const calls: string[] = []
  const fixture = express()
    .use(express.json())
    .post('/v1/chat/completions', (req, res) => {
      calls.push(req.body.messages[1].content)
      res.json({
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify([{ a: 0, b: 0, reason: '均在询问同一包裹物流' }]),
            },
          },
        ],
        usage: { prompt_tokens: 15, completion_tokens: 7 },
      })
    })
  const server = fixture.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error()
    await post('/models', {
      name: '模拟助手',
      provider: 'openai',
      model: 'test',
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      active: true,
      stream: false,
    })
    const rows = [
      {
        sampleId: 'manual-a',
        userText: '查一下物流 13500123456',
        responseMs: 450,
        intent: 'order',
        expectedIntent: 'shipping',
      },
      {
        sampleId: 'manual-b',
        userText: '邮件 a@test.invalid 的包裹到哪了',
        responseMs: 320,
        intent: 'shipping',
        expectedIntent: 'shipping',
      },
    ]
    for (const [i, run] of ['A', 'B'].entries())
      await post('/evidence/import', {
        run,
        rows: [rows[i], { sampleId: 'linked', responseMs: 210, ivrPath: '1,2', expectedIvrPath: '1,2' }],
      })
    await page.goto(route)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const modal = page.getByRole('dialog')
    const timing = page.locator('button.ev-line').filter({ hasText: '回复生成耗时' })
    await expect(timing).toContainText('配对 1')
    await button('AI 小助手').click()
    await expect(modal).toContainText('模拟助手')
    await expect(modal).toContainText('***')
    await expect(button('扫描关联')).toBeDisabled()
    expect(calls).toHaveLength(0)
    await modal.getByRole('checkbox').check()
    await button('扫描关联').click()
    await expect(page.locator('.ev-pairs').last()).toContainText('均在询问同一包裹物流')
    expect(calls).toHaveLength(1)
    expect(calls[0]).not.toMatch(/13500123456|test.invalid|manual-a|sampleId|linked/)
    expect((await report()).matches).toHaveLength(1)
    await button('确认关联').click()
    await expect(button('撤销关联')).toBeVisible()
    await page.getByRole('button', { name: /指标对比/ }).click()
    await expect(timing).toContainText('-65 ms')
    await expect(timing).toContainText('配对 2')
    await timing.click()
    await expect(modal).toContainText('配对统计')
    await modal.locator('summary').first().click()
    await expect(modal).toContainText('manual-b')
    await page.keyboard.press('Escape')
    await page.reload()
    await page.getByTitle('交换基准与对比').click()
    await expect(timing).toContainText('+65 ms')
    await page.setViewportSize({ width: 320, height: 568 })
    await page.getByRole('button', { name: /样本关联/ }).click()
    await button('撤销关联').click()
    await expect(button('撤销关联')).toHaveCount(0)
    expect((await report()).matches).toHaveLength(1)
    await page.getByRole('button', { name: /指标对比/ }).click()
    await page.getByRole('button', { name: /缺失依据/ }).click()
    await expect(page.locator('button.ev-line').filter({ hasText: '字错误率' })).toContainText('人工转写')
    expect(
      await page.locator('.ev-page').evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
test('空库示例仅读、写入密钥只显示一次、撤销和删除批次有确认', async ({ page }) => {
  const { route, post } = await tenant(page)
  await page.goto(route)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await expect(page.locator('.ev-welcome')).toBeVisible()
  await button('AI 小助手').click()
  await expect(page.getByRole('dialog')).toContainText('跨批次语义关联')
  await page.keyboard.press('Escape')
  await button('数据接入').click()
  await button('生成写入密钥').click()
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText('密钥仅显示一次')
  await page.keyboard.press('Escape')
  await button('数据接入').click()
  await expect(modal).not.toContainText('密钥仅显示一次')
  await button('停用写入').click()
  await button('确认操作').click()
  await expect(modal).toContainText('写入未启用')
  await page.keyboard.press('Escape')
  await post('/evidence/import', { run: 'A', rows: [{ sampleId: '1', success: false }] })
  await page.getByTitle('刷新', { exact: true }).click()
  await expect(page.locator('.ev-table')).toContainText('业务成功率')
  await page.getByTitle('删除批次 A').click()
  await button('取消').click()
  await page.getByTitle('删除批次 A').click()
  await button('确认删除').click()
  await expect(page.locator('.ev-welcome')).toBeVisible()
})
test('会话对比进入分层评测，导入的观测可定位到原始轮次', async ({ page }) => {
  const sessions = (await (await page.request.get('/api/state')).json()).sessions as {
    id: string
    messages: { role: string }[]
  }[]
  const list = sessions
    .filter(
      (s) => s.messages.some((m) => m.role === 'user') && s.messages.some((m) => m.role === 'assistant'),
    )
    .slice(0, 2)
  expect(list).toHaveLength(2)
  const route = '/studio#sessions/' + encodeURIComponent(list.map((s) => s.id).join(',')) + '?tab=compare'
  await page.goto(route)
  await page.locator('.scmp-title').getByRole('button', { name: '分层评测' }).click()
  const dialog = page.getByRole('dialog', { name: '工作台会话' })
  await expect(dialog).toBeVisible()
  await dialog.getByLabel('评测批次').fill('回溯用例')
  await dialog.getByRole('button', { name: '确认导入' }).click()
  await expect(dialog).toHaveCount(0)
  await page.getByRole('button', { name: /样本关联/ }).click()
  await page.getByRole('button', { name: '查看数据' }).first().click()
  await page.getByRole('button', { name: '查看轮次' }).click()
  await expect(page).toHaveURL(/#quality\/.*tab=metrics/)
  await page.goBack()
  await expect(page.locator('.ev-pairs').first()).toBeVisible()
  await expect(dialog).toHaveCount(0)
  await page.goBack()
  await expect(page.locator('.scmp-title')).toBeVisible()
})

test('图谱覆盖所有评测层，跳转到回复质检，模型评分需授权且能追溯', async ({ page }) => {
  const { route, post } = await tenant(page)
  const calls: string[] = []
  const fixture = express()
    .use(express.json())
    .post('/v1/chat/completions', (req, res) => {
      calls.push(req.body.messages[1].content)
      res.json({
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify([{ index: 0, score: 70, reason: '未说明后续的处理时间' }]),
            },
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 7 },
      })
    })
  const server = fixture.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error()
    await post('/models', {
      name: '质检模型',
      provider: 'openai',
      model: 'test',
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      active: true,
      stream: false,
    })
    await post('/evidence/import', {
      run: '线上',
      rows: [
        { sampleId: 'private-key', userText: '我的订单 1234567 怎么退款', reply: '可以退货，请联系客服。' },
      ],
    })
    await post('/evidence/rules/publish', {
      base: null,
      note: '退款标准',
      gates: [],
      checks: [{ id: randomUUID(), type: 'ai', name: '完整度', value: '有没有说明退款时间', threshold: 80 }],
    })
    await page.goto(route)
    const graph = page.locator('.ev-graph')
    await expect(graph.locator('button[data-stage]')).toHaveCount(11)
    const nodes = graph.locator('button[data-stage]')
    const edges = graph.locator('[data-from][data-to]')
    await expect(edges).toHaveCount(13)
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 800 })
      await expect(graph.locator('.ev-graph-canvas')).toHaveAttribute('data-vertical', String(width === 320))
      const a = await nodes.evaluateAll((ns) => ns.map((n) => n.getBoundingClientRect()))
      for (const [i, node] of a.entries())
        for (const other of a.slice(i + 1))
          expect(
            node.right <= other.left ||
              node.left >= other.right ||
              node.bottom <= other.top ||
              node.top >= other.bottom,
          ).toBeTruthy()
    }
    await graph.locator('[data-stage="语音识别"]').click()
    await expect(page.locator('.ev-table')).toContainText('字错误率')
    await graph.locator('[data-stage="回复质检"]').click()
    await expect(page.locator('.ev-table')).toContainText('回复字数')
    await page
      .locator('.ev-tools')
      .getByRole('button', { name: /回复质检/ })
      .click()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('AI 质检').click()
    const dialog = page.getByRole('dialog', { name: 'AI 质检' })
    await expect(dialog).toContainText('***')
    await expect(dialog).not.toContainText('1234567')
    await expect(button('确认评分')).toBeDisabled()
    expect(calls).toHaveLength(0)
    await dialog.getByRole('checkbox').check()
    await button('确认评分').click()
    await expect(page.locator('.rc-review strong')).toHaveText('未通过')
    await expect(page.locator('.rc-review')).toContainText('70/100')
    expect(calls).toHaveLength(1)
    expect(calls[0]).not.toMatch(/1234567|private-key/)
    await page.reload()
    await page.locator('.ev-tabs').getByRole('button', { name: '回复质检' }).click()
    await expect(page.locator('.rc-review')).toContainText('未说明后续的处理时间')
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
