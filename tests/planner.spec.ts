import { test, expect, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { newWorkspace } from './commitFixture.ts'
import { defaultPlanner, type PlanningAgent } from '../planning.ts'
import type { State } from '../shared.ts'

async function shot(page: Page, name: string) {
  if (!process.env.SERVICECAT_PLANNER_SHOTS) return
  await page.evaluate(async () => {
    await document.fonts.ready
    document.querySelector('.page')?.scrollTo({ top: 0, behavior: 'instant' })
  })
  await page.screenshot({ path: 'artifacts/planner/' + name + '.png', animations: 'disabled' })
}
function controls(page: Page) {
  const view = page.locator('.pl-page')
  const button = (name: string) => view.getByRole('button', { name, exact: true })
  const node = (key: string) => view.locator('.pl-node[data-node="' + key + '"]')
  const combo = (name: string) => view.getByRole('combobox', { name, exact: true })
  return { view, button, node, combo }
}

test('独立规划入口配置、保存、试跑、回放、任务回执、脱敏导出与历史快照', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const { button, node, view, combo } = controls(page)
  await page.goto(prefix + '/studio#agents')
  await page.locator('.st-agent-voice').filter({ hasText: '规划 Agent' }).first().click()
  await expect(page).toHaveURL(/#planners\/new/)
  await expect(view.locator('.pl-node')).toHaveCount(7)
  await expect(combo('接入范围')).toHaveValue('manual')
  await view.getByLabel('规划名称').fill('物流状态核验')
  await combo('接入范围').selectOption('voice')
  await node('strategy').click()
  await combo('派发策略').selectOption('priority')
  await expect(node('strategy')).toContainText('按优先级')
  await button('撤销').click()
  await expect(node('strategy')).toContainText('MCTS')
  await node('execute').click()
  await button('上移 物流查询').click()
  await expect(view.locator('.pl-worker').first()).toContainText('物流查询')
  await shot(page, 'config')
  await button('保存规划').click()
  await expect(button('用此版本试跑')).toBeVisible()
  await expect.poll(async () => (await state()).planners?.[0]?.tools[0]).toEqual('logistics.query')
  const profile = (await state()).planners![0]
  await page.reload()
  await expect(view.getByLabel('规划名称')).toHaveValue(profile.name)
  await button('独立试跑').click()
  await button('核验未发货订单').click()
  await shot(page, 'trial')
  await button('开始试跑').click()
  await expect(view.locator('.pl-result')).toContainText('未发货')
  await expect(view.locator('.pl-sequence .pl-time')).toHaveCount(10)
  await expect(view.locator('.pl-history-row')).toHaveCount(1)
  await expect(view.locator('.pl-route.active[data-loop=true]')).toHaveCount(2)
  await node('replan').click()
  await expect(view.locator('.pl-step')).toContainText('追加同一订单的状态查询')
  await button('下一步').click()
  await expect(view.locator('.pl-step')).toContainText('候选评分')
  await shot(page, 'replay')
  await button('下一步').click()
  await expect(view.locator('.pl-step')).toContainText('任务编号')
  await button('核对任务回执').click()
  await expect(page).toHaveURL(/#executions\//)
  await page.goBack()
  await expect(view.locator('.pl-step')).toContainText('任务编号')
  await button('重新回放').click()
  await expect(node('goal')).toHaveAttribute('aria-pressed', 'true')
  await expect(node('merge')).toHaveAttribute('data-status', 'unseen')
  await button('回放链路').click()
  await expect(node('decompose')).toHaveAttribute('aria-pressed', 'true')
  await button('暂停回放').click()
  await node('merge').click()
  const download = page.waitForEvent('download')
  await button('导出脱敏摘要').click()
  const summary = await readFile(await (await download).path(), 'utf8')
  expect(JSON.parse(summary)).toMatchObject({ schema: 'servicecat.planner-run.v1', status: 'completed' })
  expect(summary).not.toMatch(/SC20260518|物流状态核验|PLAN-|taskId|sessionId|turnId/)
  await button('运行链路图').click()
  await expect(page).toHaveURL(/#trace\/PLAN-/)
  await page.locator('.vt-page').getByRole('button', { name: '规划执行链路' }).click()
  await expect(view.locator('.pl-result')).toContainText('物流状态核验')
  await button('配置编排').click()
  await view.getByLabel('规划名称').fill('新版本核验')
  await expect(button('独立试跑')).toBeDisabled()
  await button('保存规划').click()
  await expect.poll(async () => (await state()).planners?.[0]?.version).toEqual(2)
  await button('执行链路').click()
  await expect(view.locator('.pl-result')).toContainText('物流状态核验 · v1')
  await expect(view.locator('.pl-result')).not.toContainText('新版本核验')
  await view.locator('.pl-settings summary').click()
  await expect(view.locator('.pl-settings')).toContainText('物流查询 → 订单查询 → 知识检索')
  await expect(view.locator('.pl-settings')).toContainText('语音对话')
  await button('从此版本复制配置').click()
  await expect(combo('接入范围')).toHaveValue('manual')
  await expect(view.getByLabel('规划名称')).toHaveValue('物流状态核验 · 副本')
  expect((await state()).tasks).toHaveLength(2)
  expect(errors).toEqual([])
})

test('规划 Agent 在窄屏可编辑，运营账号只读，过期配置必须重载', async ({ page, browser, baseURL }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const profile: PlanningAgent = await (
    await page.request.post(api + '/planners', { data: defaultPlanner('mia') })
  ).json()
  const url = prefix + '/studio#planners/' + profile.id + '?tab=config'
  const { view, button, node } = controls(page)
  await page.setViewportSize({ width: 360, height: 780 })
  await page.goto(url)
  await expect(view.locator('.pl-node')).toHaveCount(7)
  await shot(page, 'mobile')
  await node('strategy').click()
  await view.getByRole('slider', { name: '推演次数' }).press('ArrowRight')
  await expect(node('strategy')).toContainText('56')
  expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  expect(
    (await page.request.post(api + '/planners', { data: { ...profile, name: '其他管理员的改动' } })).ok(),
  ).toBeTruthy()
  await expect(view.getByRole('alert')).toContainText('重新载入')
  await expect(button('保存规划')).toBeDisabled()
  await button('重新载入').click()
  await node('goal').click()
  await expect(view.getByLabel('规划名称')).toHaveValue('其他管理员的改动')
  const credentials = { name: 'reader', password: randomUUID() }
  expect(
    (await page.request.post(api + '/auth/users', { data: { ...credentials, role: 'operator' } })).status(),
  ).toBe(201)
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  })
  try {
    expect((await context.request.post(api + '/auth/login', { data: credentials })).ok()).toBeTruthy()
    const staff = await context.newPage()
    await staff.goto(url)
    const read = controls(staff)
    await expect(read.view.getByLabel('规划名称')).toBeDisabled()
    await expect(read.button('保存规划')).toHaveCount(0)
    await read.button('独立试跑').click()
    await expect(read.button('开始试跑')).toBeDisabled()
  } finally {
    await context.close()
  }
})

test('独立菜单、英文布局、画布缩放与各阶段配置', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const { view, node, button } = controls(page)
  await page.goto(prefix + '/studio#agents')
  const menu = page.locator('aside.sidebar')
  await menu.getByRole('button', { name: '规划 Agent', exact: true }).click()
  await expect(page).toHaveURL(/#planners/)
  await expect(page.locator('.crumb')).toHaveText('智能体与策略')
  await expect(menu.locator('[aria-current=page]')).toHaveText('配置编排')
  await button('放大').click()
  await expect(view.locator('.graph-zoom-value')).toHaveText('110%')
  await view.locator('.graph-zoom-value').click()
  await expect(view.locator('.graph-zoom-value')).toHaveText('100%')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await expect(view.locator('h1')).toHaveText('Planning agent')
  await expect(button('Save planner')).toBeEnabled()
  await view.getByLabel('Planner name').fill('Order support')
  const host = await view
    .getByRole('combobox', { name: 'Service agent' })
    .locator('option:checked')
    .innerText()
  for (const key of ['goal', 'decompose', 'strategy', 'execute', 'evaluate', 'replan', 'merge']) {
    await node(key).click()
    // Names supplied by the workspace keep their original language.
    expect((await view.locator('.pl-fields').innerText()).replaceAll(host, '')).not.toMatch(
      /[\u4e00-\u9fff]/u,
    )
  }
  await shot(page, 'english')
  await page.setViewportSize({ width: 360, height: 780 })
  await node('evaluate').click()
  expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('保存并试跑可以实时查看并停止指定请求，保留取消回执，不执行后续工具', async ({ page }) => {
  let calls = 0
  const provider = createServer((req, res) => {
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    req.resume()
    calls++
    res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders()
  }).listen(0, '127.0.0.1')
  try {
    await once(provider, 'listening')
    const address = provider.address()
    if (!address || typeof address === 'string') throw Error('provider not ready')
    const { prefix } = await newWorkspace(page)
    const api = prefix + '/api'
    const { view, node, button, combo } = controls(page)
    const response = await page.request.post(api + '/models', {
      data: {
        name: '受控规划模型',
        kind: 'chat',
        provider: 'openai',
        model: 'decomposer',
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
        stream: true,
      },
    })
    expect(response.status()).toBe(201)
    const { id } = await response.json()
    await page.goto(prefix + '/studio#planners/new?tab=config')
    await node('decompose').click()
    await combo('规划模型').selectOption(id)
    await button('保存并试跑').click()
    await expect(page).toHaveURL(/#planners\/[^?]+\?tab=trial/)
    await button('开始试跑').click()
    await expect(button('停止试跑')).toBeVisible()
    await expect(node('decompose')).toHaveAttribute('data-status', 'running')
    await expect.poll(() => calls).toBe(1)
    await button('停止试跑').click()
    await expect(view.locator('.pl-result')).toContainText('已中断')
    await expect(view.locator('.pl-step')).toContainText('本轮已打断')
    const state: State = await (await page.request.get(api + '/state')).json()
    expect(state.tasks).toHaveLength(0)
    expect(state.sessions[0].status).toBe('ended')
    expect(state.sessions[0].messages.filter((m) => m.role === 'assistant')).toHaveLength(0)
    await view.locator('.pl-settings summary').click()
    await expect(view.locator('.pl-settings')).toContainText('受控规划模型 · decomposer')
  } finally {
    provider.close()
    provider.closeAllConnections()
  }
})

// Hold only the acknowledgement. The real workspace stream must deliver the
// committed deletion and unmount the editor before the request is released.
async function delayDelete(page: Page, id: string) {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const endpoint = '/api/planners/' + id
  await page.route(
    '**' + endpoint,
    async (route) => {
      const response = await route.fetch()
      await gate
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  return async () => {
    const received = page.waitForResponse(
      (res) => res.url().endsWith(endpoint) && res.request().method() === 'DELETE',
    )
    release()
    const response = await received
    expect(response.ok()).toBeTruthy()
    await response.finished()
  }
}

test('删除试跑配置后链路仍可回放，错误的会话与话轮组合不会误指其他记录', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const { view, button } = controls(page)
  const p: PlanningAgent = await (
    await page.request.post(api + '/planners', { data: defaultPlanner('mia') })
  ).json()
  const receipt = await (
    await page.request.post(api + '/planners/' + p.id + '/runs', {
      data: {
        requestId: randomUUID(),
        version: 1,
        text: '查 SC20260518 的物流',
      },
    })
  ).json()
  const href = prefix + '/studio#planners/' + p.id
  await page.goto(href + '?tab=config')
  const release = await delayDelete(page, p.id)
  page.once('dialog', (dialog) => dialog.accept())
  try {
    await button('删除规划').click()
    await expect(view.getByRole('status')).toHaveText('正在处理请求…')
    await expect(view.getByRole('heading', { name: '规划不存在' })).toHaveCount(0)
  } finally {
    await release()
  }
  await expect(page).toHaveURL(/#planners\/new/)
  const history = href + '?tab=runs&session=' + receipt.sessionId + '&turn='
  await page.goto(history + receipt.turnId)
  await expect(view.locator('.pl-scope')).toHaveText('历史快照')
  await expect(view.locator('.pl-result')).toContainText('未发货')
  await page.goto(history + randomUUID())
  await expect(view).toContainText('找不到指定的规划链路')
  await expect(view.locator('.pl-result')).toHaveCount(0)
  await view.locator('.pl-history-row').click()
  await expect(view.locator('.pl-result')).toContainText('未发货')
  await button('从此版本复制配置').click()
  await expect(button('保存规划')).toBeEnabled()
})

test('删除回执晚于切换规划时不会覆盖另一份编辑草稿', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const create = async (name: string): Promise<PlanningAgent> =>
    (await page.request.post(prefix + '/api/planners', { data: { ...defaultPlanner('mia'), name } })).json()
  const first = await create('即将删除')
  const next = await create('继续编辑')
  const { view, button, combo } = controls(page)
  await page.goto(prefix + '/studio#planners/' + first.id + '?tab=config')
  const release = await delayDelete(page, first.id)
  page.once('dialog', (dialog) => dialog.accept())
  const field = view.getByLabel('规划名称')
  try {
    await button('删除规划').click()
    await expect(view.getByRole('status')).toHaveText('正在处理请求…')
    await combo('选择规划 Agent').selectOption(next.id)
    await expect(field).toHaveValue(next.name)
    await field.fill('另一份未保存的配置')
  } finally {
    await release()
  }
  await button('保存规划').click()
  await expect(combo('选择规划 Agent')).toHaveValue(next.id)
  await expect(combo('选择规划 Agent').locator('option:checked')).toContainText('另一份未保存的配置 · v2')
  await expect(field).toHaveValue('另一份未保存的配置')
})
