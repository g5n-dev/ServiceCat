import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { EvidenceReport } from '../evidence'
import type { RuleHistory } from '../evidenceRules'
import type { Review } from '../replyChecks'
import type { State } from '../shared'

async function workspace(page: Page) {
  const password = randomUUID()
  const slug = 'chain-' + password.slice(0, 8)
  const root = '/t/' + slug
  const api = root + '/api'
  const route = root + '/studio#evaluations?tab=evidence'
  const run = '链路验收'
  expect((await page.request.post('/api/tenants', { data: { slug, name: run, password } })).status()).toBe(
    201,
  )
  expect(
    (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
  ).toBeTruthy()
  async function read<T>(path: string): Promise<T> {
    const response = await page.request.get(api + path)
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  const report = () => read<EvidenceReport>('/evidence/report?run=' + encodeURIComponent(run))
  const paste = async (rows: object[]) => {
    await page.locator('.page-head').getByRole('button', { name: '导入数据', exact: true }).click()
    const modal = page.getByRole('dialog', { name: '导入数据' })
    await modal.getByLabel('评测批次').fill(run)
    await modal.getByLabel('粘贴数据').fill(JSON.stringify(rows))
    await modal.getByRole('button', { name: '预览解析' }).click()
    await modal.getByRole('button', { name: '确认导入' }).click()
    await expect(modal).toHaveCount(0)
    await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue(run)
  }
  const sendAndImport = async (text: string, reply: RegExp) => {
    await page.goto(root + '/chat')
    await page.getByRole('button', { name: '以访客身份咨询' }).click()
    await page.getByLabel('输入消息').fill(text)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.locator('.portal-turn.assistant').last()).toContainText(reply)
    const state = await read<State>('/state')
    const session = state.sessions.find((s) => s.messages.some((m) => m.role === 'user' && m.text === text))!
    const events = state.events.filter((e) => e.sessionId === session.id)
    const dispatched = events.filter((e) => e.type === 'execution.dispatched').map((e) => e.data.capabilityId)
    await page.goto(route)
    await page.getByRole('button', { name: '工作台会话', exact: true }).click()
    const modal = page.getByRole('dialog', { name: '工作台会话' })
    await modal.getByLabel('选择会话').selectOption(session.id)
    await modal.getByLabel('评测批次').fill(run)
    await modal.getByRole('button', { name: '确认导入' }).click()
    await expect(modal).toHaveCount(0)
    await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue(run)
    await page.reload()
    await expect(page.locator('.ev-tabs')).toContainText('样本 A 1')
    const [{ data }] = (await report()).a
    expect(data).toMatchObject({ sessionId: session.id, userText: text, reply: expect.stringMatching(reply) })
    return { data, dispatched, events }
  }
  const metric = (name: string) => page.locator('button.ev-line').filter({ hasText: name })
  return { route, run, read, report, paste, sendAndImport, metric }
}

test('访客跨订单查询，工作台按实际派发顺序导入工具并按同序预期评分', async ({ page }) => {
  const { sendAndImport, paste, report, metric } = await workspace(page)
  const { data, dispatched, events } = await sendAndImport(
    '查订单 SC20260518，再查物流 SC20260519',
    /转运中心[\s\S]*未发货/,
  )
  expect(dispatched).toEqual(['logistics.query', 'order.query'])
  expect(data.intentMs).toBe(events.find((e) => e.type === 'intent.recognized')!.time)
  await paste([{ sessionId: data.sessionId, turnId: data.turnId, expectedTool: dispatched }])
  await expect(metric('工具序列匹配率')).toBeVisible()
  await page.reload()
  const row = metric('工具序列匹配率')
  await row.click()
  const detail = page.getByRole('dialog', { name: '工具序列匹配率' })
  await detail.locator('summary').click()
  const field = (name: string) =>
    detail
      .locator('dl > div')
      .filter({ has: page.getByText(name, { exact: true }) })
      .locator('dd')
  await expect(field('预期能力')).toHaveText(dispatched.join(','))
  const saved = await report()
  const actual = {
    tool: saved.a[0].data.tool,
    shown: await field('执行能力').innerText(),
    score: saved.metrics.find((m) => m.key === 'tool')!.a.value,
    cell: await row.locator('.ev-val').innerText(),
  }
  expect(actual).toEqual({
    tool: dispatched.join(','),
    shown: dispatched.join(','),
    score: 100,
    cell: expect.stringContaining('100%'),
  })
})

test('访客申请取消后尚待审批，工作台导入不能把未派发的任务算成已执行工具', async ({ page }) => {
  const { sendAndImport, metric } = await workspace(page)
  const { data, dispatched, events } = await sendAndImport('取消订单 SC20260518', /需人工审批/)
  expect(dispatched).toHaveLength(0)
  expect(events.some((e) => e.type === 'execution.waiting_approval')).toBe(true)
  await expect(metric('每轮意图数')).toContainText('1 个')
  const toolCount = await metric('每轮工具数').allTextContents()
  expect({ tool: data.tool, toolCount }).toEqual({ tool: undefined, toolCount: [] })
})

test('粘贴绝对时间事件，按识别阶段差值评估 P95，重载后核对链路节点和快照', async ({ page }) => {
  const { route, read, paste, report, metric } = await workspace(page)
  await page.goto(route)
  await paste([
    { sampleId: 't1', userEndMs: 1767225600000, asrFinalMs: 1767225600060 },
    { sampleId: 't1', event: 'asr.latency', timestamp: '2026-01-01T00:00:00.060Z', success: true },
    { sampleId: 't2', event: 'asr.latency', timestamp: '2026-01-01T00:00:15Z', value: 40 },
  ])
  const line = metric('ASR 耗时')
  await expect(line).toContainText('50 ms')
  await expect(line).toContainText('P95 60')
  expect((await report()).metrics.find((m) => m.key === 'asrLatencyMs')!.a).toEqual({
    n: 2,
    value: 50,
    p95: 60,
  })
  await page.locator('.er-bar').getByRole('button', { name: '评测规则' }).click()
  const dialog = page.getByRole('dialog', { name: '评测规则' })
  await dialog.getByRole('button', { name: '添加门槛' }).click()
  await dialog.getByLabel('指标 1', { exact: true }).selectOption('asrLatencyMs')
  await dialog.getByLabel('统计量 1').selectOption('p95')
  await dialog.getByLabel('门槛值 1').fill('55')
  await dialog.getByLabel('修改原因').fill('区分平均耗时与长尾')
  await dialog.getByRole('button', { name: '发布新版本' }).click()
  await expect(dialog.getByRole('status')).toHaveText('新版本已发布')
  await dialog.getByRole('button', { name: '保存本次评测' }).click()
  const record = page.getByRole('dialog', { name: '保存本次评测' })
  await record.getByLabel('评测备注').fill('两次识别')
  await record.getByRole('button', { name: '确认保存记录' }).click()
  await expect(dialog.locator('.er-meta').first()).toContainText('两次识别')
  await page.reload()
  const node = page.locator('[data-stage="语音识别"]')
  await expect(node).toHaveAttribute('data-status', 'bad')
  await node.click()
  await expect(page.locator('button.ev-line')).toHaveCount(1)
  await line.click()
  await expect(page.locator('.ev-details summary')).toHaveText([/t1.*60 ms/, /t2.*40 ms/])
  const rules = await read<RuleHistory>('/evidence/rules')
  expect(rules.records[0].verdict).toEqual({ status: 'fail', results: [{ status: 'fail', n: 2, value: 60 }] })
})

test('回复检查按适用意图批量保存，人工复核后重载保留原判与复核理由', async ({ page }) => {
  const { route, paste, report } = await workspace(page)
  await page.goto(route)
  await paste([
    { sampleId: 'miss', intent: 'order.query', reply: '已发货，详情稍后可查' },
    { sampleId: 'ok', intent: 'order.query', reply: '运单号 SF-01' },
    { sampleId: 'skip', intent: 'knowledge.query', reply: '周一到周五营业' },
  ])
  await page.locator('.er-bar').getByRole('button', { name: '评测规则' }).click()
  const dialog = page.getByRole('dialog', { name: '评测规则' })
  await dialog.getByRole('button', { name: '添加检查项' }).click()
  await dialog.getByLabel('检查项名称').fill('订单需带运单号')
  await dialog.getByLabel('检查方式').selectOption('includes')
  await dialog.getByLabel('检查内容').fill('运单号')
  await dialog.getByLabel('适用意图').fill('order.query')
  await dialog.getByLabel('修改原因').fill('只检查订单类回复')
  await dialog.getByRole('button', { name: '发布新版本' }).click()
  await expect(dialog.getByRole('status')).toHaveText('新版本已发布')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  async function reviews(action: () => Promise<unknown>, suffix = ''): Promise<Review[]> {
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname.endsWith('/api/evidence/reviews' + suffix) &&
          r.request().method() === (suffix ? 'POST' : 'GET'),
      ),
      action(),
    ])
    expect(response.status()).toBe(200)
    return response.json()
  }
  const open = () => page.locator('.ev-tabs').getByRole('button', { name: '回复质检' }).click()
  expect(await reviews(open)).toEqual([])
  const item = (key: string) =>
    page.locator('.rc-review').filter({ has: page.getByText(key, { exact: true }) })
  const bad = item('miss')
  await expect(bad.locator('strong')).toHaveText('未通过')
  await expect(item('ok').locator('strong')).toHaveText('通过')
  await expect(item('skip').locator('strong')).toHaveText('不适用')
  const saved = await reviews(() => page.getByRole('button', { name: '运行本页规则 2' }).click(), '/run')
  const samples = (await report()).a
  expect(saved.map((x) => x.sample).sort()).toEqual(
    samples
      .filter((s) => s.data.sampleId !== 'skip')
      .map((s) => s.id)
      .sort(),
  )
  const failed = saved.find((r) => r.sample === samples.find((s) => s.data.sampleId === 'miss')!.id)!
  expect(failed.findings[0].status).toBe('fail')
  await expect(item('ok')).toContainText('已记录')
  await expect(item('skip')).toContainText('本地预检')
  await bad.getByRole('button', { name: '人工复核' }).click()
  const modal = page.getByRole('dialog', { name: '人工复核' })
  await modal.getByLabel('复核结论').selectOption('pass')
  const save = modal.getByRole('button', { name: '保存复核' })
  await expect(save).toBeDisabled()
  const reason = '承运商尚未回传单号，本次无需提供'
  await modal.getByLabel('复核理由').fill(reason)
  const revised = await reviews(() => save.click(), '/override')
  expect(revised.find((r) => r.id === failed.id)).toMatchObject({
    findings: failed.findings,
    manual: { status: 'pass', reason },
  })
  await expect(modal).toHaveCount(0)
  await page.reload()
  await open()
  await expect(bad.locator('strong')).toHaveText('通过')
  await expect(bad).toContainText(reason)
  await expect(bad.getByRole('button', { name: '人工复核' })).toHaveCount(0)
  await bad.locator('summary').click()
  await expect(bad.locator('.rc-history')).toContainText('订单需带运单号 · 未通过')
  await expect(bad.locator('.rc-history')).toContainText(reason)
  await expect(page.getByRole('button', { name: '运行本页规则 0' })).toBeDisabled()
})
