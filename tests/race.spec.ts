import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test, expect, type Page } from '@playwright/test'
import express from 'express'
import type { State } from '../shared'

let vendorClose: (() => void) | undefined
test.afterEach(async () => {
  vendorClose?.()
  vendorClose = undefined
})

async function startVendor() {
  const app = express()
  const calls: Record<string, number> = {}
  app.post('/chat/completions', (_req, res) => {
    calls.openai = (calls.openai ?? 0) + 1
    res.json({
      choices: [{ message: { content: '订单 SC20260519 退款已提交，预计 1 到 3 个工作日到账' }, finish_reason: 'stop' }],
    })
  })
  app.post('/messages', (_req, res) => {
    calls.anthropic = (calls.anthropic ?? 0) + 1
    res.json({ content: [{ type: 'text', text: '订单退款进度：处理中，退款渠道已受理' }] })
  })
  app.post('/api/chat', (_req, res) => {
    calls.ollama = (calls.ollama ?? 0) + 1
    res.sendStatus(500)
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('vendor listen failed')
  const baseUrl = 'http://127.0.0.1:' + address.port
  return { baseUrl, calls, close: () => server.close() }
}

async function seedModel(
  page: Page,
  api: string,
  vendor: string,
  provider: 'openai' | 'anthropic' | 'ollama',
  model: string,
) {
  const response = await page.request.post(api + '/models', {
    data: { provider, kind: 'chat', name: model, model, baseUrl: vendor, stream: false, active: true },
  })
  expect(response.ok(), await response.text()).toBeTruthy()
  const body = await response.json()
  return body.id as string
}

async function workspace(page: Page) {
  const password = randomUUID()
  const slug = 'race-' + randomUUID().replaceAll('-', '').slice(0, 16)
  const root = '/t/' + slug
  const api = root + '/api'
  const created = await page.request.post('/api/tenants', { data: { slug, name: '竞跑闭环验收', password } })
  expect(created.status()).toBe(201)
  expect(
    (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
  ).toBeTruthy()
  return { root, api }
}

function attachPageErrors(page: Page, errors: string[]) {
  page.on('pageerror', (error) => errors.push(error.message))
}

test('实时竞跑：UI→/race/run→网关→本地 mock 供应商，失败隔离、密封回放零新增调用、失败提升为回归', async ({ page }) => {
  const errors: string[] = []
  attachPageErrors(page, errors)
  const vendor = await startVendor()
  vendorClose = vendor.close
  const { root, api } = await workspace(page)

  const openai = await seedModel(page, api, vendor.baseUrl, 'openai', 'race-openai')
  const anthropic = await seedModel(page, api, vendor.baseUrl, 'anthropic', 'race-anthropic')
  const ollama = await seedModel(page, api, vendor.baseUrl, 'ollama', 'race-ollama')

  await page.goto(root + '/studio#evaluations?tab=race')
  await expect(page.getByRole('heading', { name: '多模型竞跑' })).toBeVisible()

  await page.getByLabel('任务内容').fill('查一下订单 SC20260519 的退款进度')
  await page.getByLabel('期望关键词（逗号分隔，用于契约匹配）').fill('订单, 退款')
  await page.getByRole('radio', { name: '实时', exact: true }).check()

  const runResponse = page.waitForResponse((r) => r.url().endsWith('/race/run') && r.request().method() === 'POST')
  await page.getByRole('button', { name: '运行竞跑' }).click()
  const run = await (await runResponse).json()

  expect(run.transport).toBe('live')
  expect(run.live).toBe(true)
  expect(run.outcomes.map((o: { modelId: string; status: string }) => [o.modelId, o.status])).toEqual(
    expect.arrayContaining([
      [openai, 'ok'],
      [anthropic, 'ok'],
      [ollama, 'error'],
    ]),
  )
  expect(run.ranking.length).toBe(3)
  // 排名是机读评分排序（契约/完整度/成本/延迟），不是人工偏好列表；失败模型排在成功模型之后。
  const okIds = run.outcomes.filter((o: { status: string }) => o.status === 'ok').map((o: { modelId: string }) => o.modelId).sort()
  const errIds = run.outcomes.filter((o: { status: string }) => o.status !== 'ok').map((o: { modelId: string }) => o.modelId)
  const rankedIds = run.ranking.map((e: { modelId: string }) => e.modelId)
  expect(okIds.length).toBeGreaterThanOrEqual(2)
  expect(rankedIds.slice(0, okIds.length).sort()).toEqual(okIds)
  expect(rankedIds.slice(okIds.length)).toEqual(expect.arrayContaining(errIds))
  for (let i = 1; i < run.ranking.length; i++)
    expect(run.ranking[i - 1].score).toBeGreaterThanOrEqual(run.ranking[i].score)

  // transcript 展开
  await page.getByRole('button', { name: '查看 transcript' }).first().click()
  await expect(page.locator('.race-transcript').first()).toBeVisible()

  // 失败隔离：失败的 ollama 条目不影响另外两个成功结果。
  const failedEntry = page.locator('.race-entry.error')
  await expect(failedEntry).toHaveCount(1)

  // 密封回放：前后 mock 供应商调用次数不增，回放不触达传输、不写业务。
  const callsBeforeReplay = Object.values(vendor.calls).reduce((sum, n) => sum + n, 0)
  const replayResponse = page.waitForResponse((r) => /\/race\/replay\//.test(r.url()) && r.request().method() === 'POST')
  await page.getByRole('button', { name: '回放密封 transcript' }).click()
  const replay = await (await replayResponse).json()
  expect(replay.transport).toBe('sealed')
  expect(replay.replayOf).toBe(run.reportId)
  expect(replay.originReportId).toBe(run.reportId)
  expect(replay.live).toBe(false)
  // The replay carries a fresh reportId and must not overwrite the sealed original.
  expect(replay.reportId).not.toBe(run.reportId)
  expect(replay.outcomes.map((o: { lineage: { reportId: string } }) => o.lineage.reportId)).toEqual(
    run.outcomes.map((o: { lineage: { reportId: string } }) => o.lineage.reportId),
  )
  await expect.poll(() => Object.values(vendor.calls).reduce((sum, n) => sum + n, 0)).toBe(callsBeforeReplay)

  // 失败提升为回归：badcase + 正式用例落库，带来源血缘，实际重跑。
  await failedEntry.getByRole('button', { name: '提升为回归' }).click()
  await expect(page.locator('.race-regression').first()).toBeVisible()
  await expect(page.locator('.race-regression')).toContainText('重跑结果')

  // Persisted association graph: original → evaluation/badcase → rerun, read from
  // /race/reports/:id/links. Only IDs and the persisted passed flag are shown.
  await expect(page.locator('.race-links')).toBeVisible()
  const linkRow = page.locator('.race-link-row').first()
  await expect(linkRow).toContainText('原件')
  await expect(linkRow).toContainText('评估')
  await expect(linkRow.getByRole('button', { name: '查看回归' })).toBeVisible()
  const rerunButton = linkRow.getByRole('button', { name: '查看重跑报告' })
  await expect(rerunButton).toBeVisible()

  // Open the persisted rerun report from the link; the association survives the jump.
  const state: State = await (await page.request.get(api + '/state')).json()
  const promoted = (state.badCases ?? []).find((b) => b.race?.reportId === run.reportId)
  expect(promoted?.rerunReportId).toBeTruthy()
  await rerunButton.click()
  await expect(page.locator('.race-entry').first()).toBeVisible()
  await expect(page.locator('.race-link-row').first()).toContainText(promoted!.rerunReportId!.slice(0, 8))

  // Reopen the original from history after a reload: the persisted link must still be visible.
  // Full reload clears the in-memory open report; the history list then renders
  // from persisted reports. A hash-only goto would keep the SPA state and the
  // open report, so the reload must actually re-bind the document.
  await page.reload()
  const history = await (await page.request.get(api + '/race/reports')).json()
  expect(history.some((r: { reportId: string }) => r.reportId === run.reportId)).toBeTruthy()
  const originalBtn = page.locator(`.race-history button[data-report-id="${run.reportId}"]`)
  await expect(originalBtn).toBeVisible()
  await originalBtn.click()
  await expect(page.locator('.race-links')).toBeVisible()
  await expect(page.locator('.race-link-row').first()).toContainText(run.reportId.slice(0, 8))

  await page.locator('.race-link-row').first().getByRole('button', { name: '查看回归' }).click()
  await expect(page).toHaveURL(new RegExp('#quality/[a-z0-9-]+\\?tab=cases'))

  const badcase = (state.badCases ?? []).find((b) => b.race?.reportId === run.reportId)
  expect(badcase, 'badcase 应带 race 血缘').toBeTruthy()
  expect(badcase!.race!.modelId).toBe(ollama)
  expect(badcase!.race!.outcomeId).toBe(run.outcomes.find((o: { modelId: string }) => o.modelId === ollama).outcomeId)
  const evaluation = (state.evaluations ?? []).find((e) => e.origin?.kind === 'race')
  expect(evaluation, '正式用例 origin 应为 race').toBeTruthy()
  if (evaluation && evaluation.origin?.kind === 'race') expect(evaluation.origin.reportId).toBe(run.reportId)

  expect(errors).toEqual([])
})

test('离线夹具：默认模式不触达供应商，零 mock 调用，报告标记 live=false', async ({ page }) => {
  const errors: string[] = []
  attachPageErrors(page, errors)
  const vendor = await startVendor()
  vendorClose = vendor.close
  const { root, api } = await workspace(page)

  await seedModel(page, api, vendor.baseUrl, 'openai', 'race-offline')
  await page.goto(root + '/studio#evaluations?tab=race')
  await expect(page.getByRole('heading', { name: '多模型竞跑' })).toBeVisible()

  await page.getByLabel('任务内容').fill('查订单 SC20260519 退款')
  const before = Object.values(vendor.calls).reduce((sum, n) => sum + n, 0)
  const runResponse = page.waitForResponse((r) => r.url().endsWith('/race/run') && r.request().method() === 'POST')
  await page.getByRole('button', { name: '运行竞跑' }).click()
  const run = await (await runResponse).json()
  expect(run.transport).toBe('fixture')
  expect(run.live).toBe(false)
  await expect
    .poll(() => Object.values(vendor.calls).reduce((sum, n) => sum + n, 0))
    .toBe(before)

  // 离线门禁返回机读结论与退出码。
  const gateResponse = page.waitForResponse((r) => r.url().endsWith('/race/gate') && r.request().method() === 'POST')
  await page.getByRole('button', { name: '离线门禁' }).click()
  const gate = await (await gateResponse).json()
  expect([0, 1, 3]).toContain(gate.exitCode)

  const state: State = await (await page.request.get(api + '/state')).json()
  expect((state.evaluations ?? []).find((e) => e.origin?.kind === 'race')).toBeFalsy()
  expect(errors).toEqual([])
})

test('窄屏与英语：竞跑页双语完整、无横向溢出、无 pageerror', async ({ page }) => {
  const errors: string[] = []
  attachPageErrors(page, errors)
  await page.setViewportSize({ width: 360, height: 720 })
  const { root } = await workspace(page)
  await page.goto(root + '/studio')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click()

  await page.goto(root + '/studio#evaluations?tab=race')
  await expect(page.getByRole('heading', { name: 'Multi-model race' })).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Offline fixtures' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Run race' })).toBeVisible()

  const overflow = await page.evaluate(() => {
    const hub = document.querySelector('.race-hub') as HTMLElement
    return { scroll: hub.scrollWidth, client: hub.clientWidth }
  })
  expect(overflow.scroll).toBeLessThanOrEqual(overflow.client)

  // A corrupted persisted row must be visible in the UI, not disappear into an
  // empty history with only a transient toast.
  await page.route('**/api/race/reports', async (route) => {
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'corrupt report corrupt-123', reason: 'integrity_mismatch', corruptReports: ['corrupt-123'] }),
    })
  })
  await page.reload()
  await expect(page.locator('.race-history-error')).toContainText('corrupt-123')
  expect(errors).toEqual([])
})
