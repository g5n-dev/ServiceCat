import { expect, test, type Locator, type Page } from '@playwright/test'
import express from 'express'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { Flow, State } from '../shared'
import { recordDialogue, recordSchedule } from './dialogueMedia'

test.use({ video: { mode: 'on', size: { width: 1440, height: 900 } } })

const rootDir = resolve(import.meta.dirname, '..')
const output = join(rootDir, 'docs/screenshots/harness-round10')
const showcase = join(rootDir, 'docs/showcase')
const work = join(showcase, '.work')
mkdirSync(output, { recursive: true })
mkdirSync(work, { recursive: true })
const records: Record<string, unknown>[] = []
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
const order = 'SC20260518'
const QWEN = 'qwen3.5-397b-a17b-think_sierra_2026-03-02'

function distHash() {
  const hash = createHash('sha256')
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile()) {
        hash.update(relative(join(rootDir, 'dist'), path))
        hash.update(readFileSync(path))
      }
    }
  }
  visit(join(rootDir, 'dist'))
  return hash.digest('hex')
}
const buildHash = distHash()

async function capture(page: Page, path: string, scenario: string) {
  await page.evaluate(() => document.fonts.ready)
  const bytes = await page.screenshot({ path, fullPage: true, animations: 'disabled' })
  records.push({
    path: relative(rootDir, path), scenario, buildHash,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    viewport: page.viewportSize(),
    locale: await page.locator('html').getAttribute('lang'),
    theme: await page.locator('html').getAttribute('data-theme'),
    soundStyle: await page.locator('html').getAttribute('data-sound-style'),
  })
}
async function saveVideo(page: Page, name: string, closeUp?: Awaited<ReturnType<typeof recordDialogue>>, start?: number) {
  const video = page.video()
  await page.close()
  if (!video) throw new Error('video recording missing')
  const path = join(work, name)
  await video.saveAs(path)
  records.push({ path: relative(rootDir, path), scenario: 'video-source', buildHash, closeUp, start })
}
async function workspace(page: Page, label: string) {
  const password = randomUUID()
  const slug = 'media-' + randomUUID().replaceAll('-', '').slice(0, 16)
  const prefix = '/t/' + slug
  const created = await page.request.post('/api/tenants', { data: { slug, name: label, password } })
  expect(created.status()).toBe(201)
  expect((await page.request.post(prefix + '/api/auth/login', { data: { name: 'admin', password } })).ok()).toBeTruthy()
  return { prefix, api: prefix + '/api' }
}
async function speechFixture(page: Page) {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext()
      return context.createMediaStreamDestination().stream
    }
    Object.defineProperty(window, 'SpeechRecognition', {
      value: class {
        onresult!: (result: unknown) => void
        receive = (event: Event) => this.onresult({ resultIndex: 0, results: [{ 0: { transcript: (event as CustomEvent).detail.transcript }, isFinal: (event as CustomEvent).detail.isFinal }] })
        start() { window.addEventListener('transcript', this.receive) }
        abort() { window.removeEventListener('transcript', this.receive) }
      },
    })
  })
}

test('decision timeline and approval video', async ({ page, request }) => {
  const before = await (await request.get('/api/state')).json() as State
  const oldAddress = before.orders!.find((item) => item.id === order)!.address
  const nextAddress = '上海市徐汇区天平路100号'
  const created = await request.post('/api/sessions', { data: { agentId: 'mia', channel: 'chat' } })
  const session = await created.json()
  await request.post('/api/sessions/' + session.id + '/messages', { data: { text: '修改地址 ' + order + ' 地址改为' + nextAddress } })
  const pending = await (await request.get('/api/state')).json() as State
  const task = pending.tasks.find((item) => item.capabilityId === 'order.address')!
  await page.goto('/studio#executions/' + task.id)
  const detail = page.locator('.op-detail')
  await button(detail, '批准执行').click()
  await button(page.getByRole('dialog', { name: '批准执行' }), '确认批准执行').click()
  const ledger = detail.locator('.decision-ledger')
  await expect(ledger.locator('[data-decision-action="complete"]')).toHaveCount(1)
  await expect(ledger).toContainText(oldAddress)
  await expect(ledger).toContainText(nextAddress)
  await expect(ledger).toContainText('结果哈希')
  await ledger.scrollIntoViewIfNeeded()
  await capture(page, join(output, 'decision-timeline.png'), 'approved write and immutable receipt')
  await saveVideo(page, 'approval-round10.webm')
})

test('model groups and explicit vision guard', async ({ page }) => {
  await page.goto('/studio#models')
  await expect(page.locator('.mg-presets').getByRole('group', { name: '云端服务' })).toBeVisible()
  await capture(page, join(output, 'model-groups.png'), 'provider groups')
  await capture(page, join(rootDir, 'docs/screenshots/model-connect.png'), 'current model connection page')
  await button(page, '添加模型').click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('summary', { hasText: '调用参数' }).click()
  const vision = dialog.getByLabel('允许图片输入')
  await expect(vision).not.toBeChecked()
  await vision.scrollIntoViewIfNeeded()
  await capture(page, join(output, 'model-vision.png'), 'vision guard default off')
})

test('withdrawal 409 remains locked after question is withdrawn', async ({ page }) => {
  const { prefix } = await workspace(page, '409 媒体验收')
  const state = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
  const guest = await page.context().newPage()
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  const replies = guest.locator('.portal-turn.assistant')
  async function send(text: string) {
    const n = await replies.count()
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(replies).toHaveCount(n + 1)
    return replies.last()
  }
  await expect(await send('请退款 ' + order)).toContainText('需人工审批')
  await expect(await send('请退款 SC20260519')).toContainText('需人工审批')
  const first = (await state()).tasks.find((t) => t.input.orderId === order)!
  await page.goto(prefix + '/studio#executions/' + first.id)
  await button(page.locator('.ad-preview'), '批准执行').click()
  const dialog = page.getByRole('dialog')
  const approve = button(dialog, '确认批准执行')
  await expect(approve).toBeEnabled()
  let unblock!: () => void
  const gate = new Promise<void>((resolve) => { unblock = resolve })
  let held = false
  const path = '**/api/tasks/' + first.id + '/approve'
  await page.route(path, async (route) => { held = true; await gate; await route.continue() }, { times: 1 })
  const result = page.waitForResponse(path)
  try {
    await approve.click()
    await expect.poll(() => held).toBe(true)
    await send('撤回上一笔退款')
    await expect(dialog).toContainText('撤回待确认')
    await send('我没让你撤回')
    await expect(dialog).not.toContainText('撤回待确认')
  } finally { unblock() }
  expect((await result).status()).toBe(409)
  await expect(dialog.getByRole('alert')).toContainText('撤回确认状态已变化')
  await expect(approve).toBeDisabled()
  await capture(page, join(output, 'approval-409-locked.png'), 'withdrawn question keeps stale approval locked')
  await capture(page, join(rootDir, 'docs/screenshots/intent-withdrawal-choice-after-conflict.png'), 'current conflict state')
  await guest.close()
})

test('FlowStudio remote deletion stays interactive', async ({ page, request }) => {
  const flow: Flow = {
    id: 'flow-' + randomUUID(), name: '最终删除防护演示', enabled: false,
    nodes: [
      { id: 'start', type: 'trigger', x: 0, y: 100, label: '收到请求', value: '*' },
      { id: 'reply', type: 'reply', x: 260, y: 100, label: '回复用户', value: '{{result}}' },
    ],
    edges: [{ id: 'start-reply', source: 'start', target: 'reply' }],
  }
  expect((await request.post('/api/flows', { data: flow })).ok()).toBeTruthy()
  await page.goto('/studio#flow/' + flow.id)
  await expect(page.locator('.st-canvas')).toBeVisible()
  expect((await request.delete('/api/flows/' + flow.id)).ok()).toBeTruthy()
  await expect.poll(async () => {
    const state: State = await (await request.get('/api/state')).json()
    return state.flows.some((item) => item.id === flow.id)
  }).toBe(false)
  await expect(page.locator('.st-canvas')).toBeVisible()
  await capture(page, join(output, 'flow-studio-delete.png'), 'remote deletion fallback')
})

test('Voice particles, dark, narrow English and interim video', async ({ page, request }) => {
  await speechFixture(page)
  await page.goto('/studio#voice')
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: '粒子', exact: true }).check()
  await capture(page, join(rootDir, 'docs/screenshots/preferences.png'), 'particle preference control')
  await page.keyboard.press('Escape')
  const created = page.waitForResponse((r) => r.url().endsWith('/api/sessions') && r.request().method() === 'POST')
  await button(page, '开始对话').click()
  const session = await (await created).json()
  try {
    await expect(button(page, '关闭麦克风')).toBeVisible()
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('transcript', { detail: { transcript: '帮我查一下昨天的订单', isFinal: true } })))
    await expect(page.locator('.meteor[data-stage] canvas').first()).toBeAttached({ timeout: 8000 })
    await capture(page, join(output, 'voice-particles.png'), 'real intent drives particle canvas')
    await capture(page, join(rootDir, 'docs/screenshots/meteor.png'), 'current meteor particle engine')
    await button(page, '外观与语言').click()
    await page.getByRole('radio', { name: '深色', exact: true }).check()
    await page.keyboard.press('Escape')
    await capture(page, join(output, 'voice-particles-dark.png'), 'dark particle field')
    await button(page, '外观与语言').click()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 390, height: 700 })
    await capture(page, join(output, 'voice-particles-mobile-en.png'), 'narrow English particle field')
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('transcript', { detail: { transcript: 'Check order SC20260519', isFinal: false } })))
    await expect(page.locator('.captions .muted')).toContainText('Check order SC20260519')
    await expect(page.locator('.no-caption')).toHaveCount(0)
    await capture(page, join(output, 'voice-interim.png'), 'interim transcript without empty-state flash')
  } finally {
    await request.post('/api/sessions/' + session.id + '/end', { data: {} })
  }
  await saveVideo(page, 'voice-round10.webm')
})

test('tau2 Standard matrix and deployment mapping', async ({ page }) => {
  await page.goto('/studio#evaluations?tab=leaderboard')
  await expect(page.getByRole('heading', { name: 'τ² 官方榜单矩阵' })).toBeVisible()
  await expect(page.locator('.lb-table tbody tr')).toHaveCount(8)
  // The native Vertex Gemini row keeps its official ID and vertex-native badge.
  await expect(page.locator('.lb-table')).toContainText('vertex_ai/gemini-3-flash-preview')
  await expect(page.locator('.lb-table')).toContainText('Vertex Gemini 原生')
  await capture(page, join(output, 'tau2-standard-matrix.png'), 'official reference columns')
  const scroller = page.locator('.lb-scroll')
  await scroller.evaluate((el) => { el.scrollLeft = el.scrollWidth })
  await capture(page, join(output, 'tau2-standard-adapter.png'), 'ServiceCat adapter columns')
  const row = page.locator('tr', { has: page.locator('.lb-dir', { hasText: QWEN }) })
  await row.getByRole('button', { name: '绑定 / 配置' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('input.mono').first().fill('qwen3.5-397b-a17b-local')
  await dialog.locator('input.mono').nth(1).fill('http://127.0.0.1:8000/v1')
  await expect(dialog.getByRole('button', { name: '保存映射' })).toBeEnabled()
  await capture(page, join(output, 'tau2-binding.png'), 'dynamic model ID and base URL')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 360, height: 720 })
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await capture(page, join(output, 'tau2-standard-mobile-en.png'), 'narrow English matrix')
})

test('live race, transcript and failure regression', async ({ page }) => {
  const vendor = express()
  vendor.use(express.json())
  vendor.post('/chat/completions', (_req, res) => res.json({ choices: [{ message: { content: '订单 SC20260519 退款已提交，预计 1 到 3 个工作日到账' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 } }))
  vendor.post('/messages', (_req, res) => res.json({ content: [{ type: 'text', text: '订单退款进度：处理中，退款渠道已受理' }] }))
  vendor.post('/api/chat', (_req, res) => res.sendStatus(500))
  const server = vendor.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('vendor listen failed')
  try {
    const { prefix, api } = await workspace(page, '竞跑媒体验收')
    for (const [provider, model] of [['openai', 'race-openai'], ['anthropic', 'race-anthropic'], ['ollama', 'race-ollama']] as const) {
      const response = await page.request.post(api + '/models', { data: { provider, kind: 'chat', name: model, model, baseUrl: 'http://127.0.0.1:' + address.port, stream: false, active: true } })
      expect(response.ok()).toBeTruthy()
    }
    await page.goto(prefix + '/studio#evaluations?tab=race')
    await page.getByLabel('任务内容').fill('查一下订单 SC20260519 的退款进度')
    await page.getByLabel('期望关键词（逗号分隔，用于契约匹配）').fill('订单, 退款')
    await page.getByRole('radio', { name: '实时', exact: true }).check()
    const running = page.waitForResponse((r) => r.url().endsWith('/race/run') && r.request().method() === 'POST')
    await button(page, '运行竞跑').click()
    const report = await (await running).json()
    expect(report.outcomes.filter((o: { status: string }) => o.status === 'ok')).toHaveLength(2)
    await page.getByRole('button', { name: '查看 transcript' }).first().click()
    const failed = page.locator('.race-entry.error')
    await expect(failed).toHaveCount(1)
    await failed.getByRole('button', { name: '提升为回归' }).click()
    await expect(page.locator('.race-regression')).toContainText('重跑结果')
    // Persisted original → evaluation/badcase → rerun association must be visible
    // in the same captured build (read from the links endpoint, not fabricated).
    await expect(page.locator('.race-links')).toBeVisible()
    await expect(page.locator('.race-link-row')).toHaveCount(1)
    await capture(page, join(output, 'race-live-contract.png'), 'live race failure isolation transcript and regression')
  } finally {
    server.close()
  }
})

test.describe('dialogue replay and knowledge map', () => {
  test('intent and slot changes from live conversation to recorded evidence', async ({ page }) => {
    test.setTimeout(90_000)
    const recordingStart = performance.now()
    const { prefix } = await workspace(page, '银杉服务中心')
    const shot = (name: string, scenario: string) =>
      capture(page, join(rootDir, 'docs/screenshots', name + '.png'), scenario)
    const closeUp = await recordDialogue(page, prefix, recordingStart, shot)
    await saveVideo(page, 'dialogue.webm', closeUp)
  })

  test('nested priorities, dependency and actual dispatch in a single turn', async ({ page }) => {
    test.setTimeout(90_000)
    const recordingStart = performance.now()
    const { prefix } = await workspace(page, '银杉服务中心')
    const shot = (name: string, scenario: string) =>
      capture(page, join(rootDir, 'docs/screenshots', name + '.png'), scenario)
    const start = await recordSchedule(page, prefix, recordingStart, shot)
    await saveVideo(page, 'intent-schedule.webm', undefined, start)
  })

  test('two orders in the same turn, on a phone', async ({ page }) => {
    const { prefix, api } = await workspace(page, '银杉服务中心')
    const session = await page.request.post(api + '/sessions', {
      data: { agentId: 'mia', channel: 'chat', name: '赵女士' },
    })
    expect(session.ok()).toBeTruthy()
    const { id } = await session.json()
    const turn = await page.request.post(api + '/sessions/' + id + '/messages', {
      data: { text: '查订单 SC20260518，再查物流 SC20260519' },
    })
    expect(turn.ok()).toBeTruthy()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(prefix + '/studio#sessions/' + id)
    await page.getByRole('button', { name: /切换同轮意图/ }).click()
    await expect(page.locator('.conversation .is-confirmed')).toContainText('SC20260519')
    await expect(page.locator('.transcript .dt-entity[data-related]')).toHaveText(['SC20260519', 'SC20260519'])
    await expect(page.locator('.transcript .tool-call [data-related]')).toContainText('SC20260519')
    await page.mouse.move(10, 50)
    await page.waitForTimeout(800)
    await capture(page, join(rootDir, 'docs/screenshots/dialogue-mobile.png'), 'second request in speech order')
  })

  test('knowledge map in dark and mobile views', async ({ page }) => {
    await page.goto('/studio#knowledge?tab=ontology')
    await expect(page.locator('.ks-nebula')).toBeVisible()
    const types = page.locator('.ks-head select')
    await expect(types).toHaveCSS('appearance', 'base-select')
    await types.click()
    await expect(page.locator('.ks-head select:open')).toBeVisible()
    // Playwright cannot fast-forward the native picker pseudo-element on every Chrome version.
    await types.evaluate(async (el) => {
      await new Promise(requestAnimationFrame)
      await Promise.all(el.getAnimations({ subtree: true }).map((item) => item.finished))
    })
    await capture(page, join(rootDir, 'docs/screenshots/knowledge-menu.png'), 'knowledge map filters')
    await page.keyboard.press('Escape')
    await expect(page.locator('.ks-head select:open')).toHaveCount(0)
    await page.locator('.theme-quick').first().click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await capture(page, join(rootDir, 'docs/screenshots/knowledge-map-dark.png'), 'dark nebula')
    await page.locator('.theme-quick').first().click()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.locator('.ks-star').first()).toBeVisible()
    await capture(page, join(rootDir, 'docs/screenshots/knowledge-map-mobile.png'), 'narrow knowledge map')
  })
})

test.afterAll(() => {
  writeFileSync(join(rootDir, 'docs/harness-media-manifest.json'), JSON.stringify({ buildHash, records }, null, 2) + '\n')
})
