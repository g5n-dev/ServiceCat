import { randomUUID } from 'node:crypto'
import express from 'express'
import { once } from 'node:events'
import { test, expect, type Page } from '@playwright/test'

async function workspace(page: Page) {
  const password = randomUUID()
  const slug = 'lb-' + randomUUID().replaceAll('-', '').slice(0, 16)
  const root = '/t/' + slug
  const api = root + '/api'
  const created = await page.request.post('/api/tenants', { data: { slug, name: 'τ² 榜单验收', password } })
  expect(created.status()).toBe(201)
  expect(
    (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
  ).toBeTruthy()
  return { root, api }
}

async function startVendor() {
  const app = express()
  app.use(express.json())
  app.post('/chat/completions', (_req, res) => {
    res.json({
      choices: [{ message: { content: '订单 SC20260519 退款已提交，预计 1 到 3 个工作日到账' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 },
    })
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('vendor listen failed')
  const baseUrl = 'http://127.0.0.1:' + address.port
  return { baseUrl, close: () => server.close() }
}

const KNOWN_REASONS = ['voice', 'demo', 'banking-only', 'partial-core', 'legacy']

let vendorClose: (() => void) | undefined
test.afterEach(async () => {
  await vendorClose?.()
  vendorClose = undefined
})

test('τ² 榜单矩阵：官方参考与 ServiceCat 状态分栏，8 提交 / 7 模型，未验证联通，无 pageerror', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))

  const { root, api } = await workspace(page)
  await page.goto(root + '/studio#evaluations?tab=leaderboard')

  await expect(page.getByRole('heading', { name: 'τ² 官方榜单矩阵' })).toBeVisible()

  // Primary matrix rows: 8 submissions.
  const rows = page.locator('.lb-table tbody tr')
  await expect(rows).toHaveCount(8)

  // Strict column groups are both rendered.
  await expect(page.getByRole('columnheader', { name: '官方参考（只读）' })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: 'ServiceCat 侧' })).toBeVisible()

  // Known official API IDs are preserved; unknown entries show the user-ID gap.
  await expect(page.getByText('claude-sonnet-4-5-20250929')).toBeVisible()
  await expect(page.getByText('vertex_ai/gemini-3-flash-preview')).toBeVisible()
  await expect(page.getByText('vertex_ai/gemini-3-pro-preview')).toBeVisible()
  expect(await page.getByText('需用户部署 ID').count()).toBeGreaterThan(0)

  // Real connection is unverified for every row (no probe/key used).
  await expect(page.locator('.lb-badge.muted')).toHaveCount(8)

  // Excluded legacy/custom/banking-only entries are listed, not promoted.
  await expect(page.getByText(/排除项/)).toBeVisible()

  // Reason classification on the projected matrix: every excluded entry carries
  // a known reason, and the vendored snapshot covers legacy / partial-core /
  // banking-only categories; none of them leaks into the primary matrix.
  const res = await page.request.get(api + '/tau2/leaderboard')
  expect(res.ok()).toBeTruthy()
  const matrix = await res.json()
  const reasons = matrix.excluded.map((e: { reason: string }) => e.reason)
  for (const reason of reasons) {
    expect(KNOWN_REASONS).toContain(reason)
  }
  expect(reasons).toContain('banking-only')
  expect(reasons).toContain('partial-core')
  expect(reasons).toContain('legacy')
  const primaryIds = new Set(matrix.primary.map((e: { dirId: string }) => e.dirId))
  for (const ex of matrix.excluded) {
    expect(primaryIds.has(ex.dirId as string)).toBe(false)
  }
  expect(matrix.primary).toHaveLength(8)
  expect(new Set(matrix.primary.map((e: { displayName: string | null }) => e.displayName)).size).toBe(7)

  expect(errors, 'no pageerror').toEqual([])
})

const QWEN = 'qwen3.5-397b-a17b-think_sierra_2026-03-02'
const GPT52 = 'gpt-5-2_sierra_2026-02-26'

function rowFor(page: Page, dirId: string) {
  return page.locator('tr', { has: page.locator('.lb-dir', { hasText: dirId }) })
}

test('部署映射：UI 保存→重开留存→模型入库；模拟器角色独立，真实联通保持未验证', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))

  const { root, api } = await workspace(page)
  await page.goto(root + '/studio#evaluations?tab=leaderboard')
  await expect(page.getByRole('heading', { name: 'τ² 官方榜单矩阵' })).toBeVisible()

  // Qwen has no public API ID: the save action must be blocked until a model ID is entered.
  const qwenRow = rowFor(page, QWEN)
  await qwenRow.getByRole('button', { name: '绑定 / 配置' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const saveBtn = dialog.getByRole('button', { name: '保存映射' })
  await expect(saveBtn).toBeDisabled()

  await dialog.locator('input.mono').first().fill('qwen3.5-397b-a17b-local')
  await dialog.locator('input.mono').nth(1).fill('http://127.0.0.1:8000/v1')
  await expect(saveBtn).toBeEnabled()
  await saveBtn.click()
  await expect(dialog).toBeHidden()
  await expect(qwenRow.locator('.lb-bind-saved .lb-badge.ok')).toContainText('已保存')
  await expect(qwenRow).toContainText('qwen3.5-397b-a17b-local')

  // Reopen the workspace: the binding and its ModelConfig survive a reload.
  await page.goto(root + '/studio#evaluations?tab=leaderboard')
  await expect(rowFor(page, QWEN)).toContainText('qwen3.5-397b-a17b-local')

  const state = await (await page.request.get(api + '/state')).json()
  const qwenBinding = (state.matrixBindings ?? []).find((b: { dirId: string }) => b.dirId === QWEN)
  expect(qwenBinding, 'Qwen binding persisted to state').toBeTruthy()
  expect(qwenBinding.role).toBe('agent')
  expect(qwenBinding.model).toBe('qwen3.5-397b-a17b-local')
  const boundModel = (state.models ?? []).find((m: { id: string }) => m.id === qwenBinding.modelId)
  expect(boundModel, 'bound model is selectable in race/agent flows').toBeTruthy()
  expect(boundModel.kind).toBe('chat')

  // GPT-5.2 is saved independently as the user-simulator role.
  const gptRow = rowFor(page, GPT52)
  await gptRow.getByRole('button', { name: '绑定 / 配置' }).click()
  const simDialog = page.getByRole('dialog')
  await simDialog.locator('select').selectOption('simulator')
  await simDialog.locator('input.mono').first().fill('gpt-5.2')
  await simDialog.locator('input.mono').nth(1).fill('https://api.openai.com/v1')
  await simDialog.getByRole('button', { name: '保存映射' }).click()
  await expect(simDialog).toBeHidden()

  const refreshed = await (await page.request.get(api + '/state')).json()
  const simBinding = (refreshed.matrixBindings ?? []).find((b: { dirId: string }) => b.dirId === GPT52)
  expect(simBinding.role).toBe('simulator')
  expect(simBinding.model).toBe('gpt-5.2')

  // No real probe was called: every row still shows unverified real connection.
  await expect(page.locator('.lb-badge.muted')).toHaveCount(8)
  expect(errors, 'no pageerror').toEqual([])
})

test('窄屏与英语：榜单双语完整、无横向溢出、无 pageerror', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.setViewportSize({ width: 360, height: 720 })
  const { root } = await workspace(page)
  await page.goto(root + '/studio')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click()

  await page.goto(root + '/studio#evaluations?tab=leaderboard')
  await expect(page.getByRole('heading', { name: 'τ² Official Leaderboard Matrix' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Bind / Configure' }).first()).toBeVisible()
  await expect(page.locator('.lb-banner')).not.toContainText('未运行官方')

  const overflow = await page.evaluate(() => {
    const board = document.querySelector('.lb-board') as HTMLElement
    return { scroll: board.scrollWidth, client: board.clientWidth }
  })
  expect(overflow.scroll).toBeLessThanOrEqual(overflow.client)
  expect(errors, 'no pageerror').toEqual([])
})

test('UI 绑定 → 竞跑选择 → live 竞跑 → transcript/审计血缘', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const vendor = await startVendor()
  vendorClose = () => vendor.close()

  const { root, api } = await workspace(page)
  await page.goto(root + '/studio#evaluations?tab=leaderboard')
  await expect(page.getByRole('heading', { name: 'τ² 官方榜单矩阵' })).toBeVisible()

  const row = rowFor(page, GPT52)
  await row.getByRole('button', { name: '绑定 / 配置' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('input.mono').first().fill('e2e-openai')
  await dialog.locator('input.mono').nth(1).fill(vendor.baseUrl)
  await dialog.getByRole('button', { name: '保存映射' }).click()
  await expect(dialog).toBeHidden()
  await expect(row).toContainText('e2e-openai')

  const bound = await (await page.request.get(api + '/tau2/leaderboard')).json()
  const binding = bound.primary.find((e: { dirId: string }) => e.dirId === GPT52).binding
  expect(binding.modelId).toBeTruthy()

  // Reload so the race hub reads the persisted ModelConfig from server state.
  await page.goto(root + '/studio#evaluations?tab=race')
  await expect(page.getByRole('heading', { name: '多模型竞跑' })).toBeVisible()
  await page.getByRole('radio', { name: '实时', exact: true }).check()

  const modelCheckbox = page.locator('.race-model', { hasText: 'e2e-openai' })
  await expect(modelCheckbox).toBeVisible()
  await modelCheckbox.locator('input').check()

  await page.getByLabel('任务内容').fill('查一下订单 SC20260519 的退款进度')
  await page.getByLabel('期望关键词（逗号分隔，用于契约匹配）').fill('订单, 退款')

  const runResponse = page.waitForResponse(
    (r) => r.url().endsWith('/race/run') && r.request().method() === 'POST',
  )
  await page.getByRole('button', { name: '运行竞跑' }).click()
  const report = await (await runResponse).json()
  const outcome = report.outcomes[0]
  expect(outcome.status).toBe('ok')
  expect(outcome.text).toContain('退款')

  await page.locator('.race-entry.ok').first().getByRole('button', { name: '查看 transcript' }).click()
  await expect(page.locator('.race-transcript').first()).toBeVisible()

  const state = await (await page.request.get(api + '/state')).json()
  const audit = (state.events ?? []).find(
    (e: { type: string; data: { modelId: string } }) =>
      e.type === 'race.outcome.ok' && e.data.modelId === binding.modelId,
  )
  expect(audit, 'race audit carries the bound model identity').toBeTruthy()
  expect(audit.data.provider).toBe('openai')
  expect(errors, 'no pageerror').toEqual([])
})
