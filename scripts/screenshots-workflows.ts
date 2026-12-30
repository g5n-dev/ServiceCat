import type { Page } from '@playwright/test'
import type { State } from '../shared'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

// Capture the overview and the close-up from one real header. A stale bundle
// must fail here instead of silently replacing the README with an old avatar.
export async function captureWorkspace(page: Page, output: string) {
  const capture = async (name: string) => {
    await page.mouse.move(700, 59)
    const account = page.getByRole('button', { name: '账户', exact: true })
    await account.locator('.profile-ears .profile-headset').waitFor({ timeout: 8000 })
    await page.locator('.topbar .ops-launch + .alert-icon + .profile').waitFor({ timeout: 8000 })
    if ((await page.locator('.topbar img').count()) !== 1) throw Error('顶栏应只显示账户头像')
    await account.locator('img').evaluate((photo: HTMLImageElement) => photo.decode())
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({
      animations: 'disabled',
      path: join(output, 'workspace-' + name + '.png'),
      scale: 'css',
    })
  }
  await page.goto('/studio#overview')
  await page.locator('[data-metric=active]').waitFor()
  await capture('overview')
  await page.screenshot({
    animations: 'disabled',
    clip: { x: page.viewportSize()!.width - 154, y: 0, width: 154, height: 60 },
    path: join(output, 'profile-accessory.png'),
  })
  await page.goto('/studio#sessions/SC-8216')
  await page.locator('.result-card').first().waitFor()
  await capture('inbox')
  await page.setViewportSize({ width: 1440, height: 940 })
  await page.goto('/studio#knowledge?tab=ontology')
  await page.locator('.ks-star').first().waitFor()
  await capture('graph')
  await page.goto('/studio#quality?tab=training')
  const desk = page.locator('.ta-page')
  await desk.locator('.ta-modes').getByRole('button', { name: 'Multi-dimensional' }).click()
  await desk.getByLabel('客户原话 · Prompt').fill('请问昨天的订单发货了吗？')
  await desk.getByLabel('待评回复').fill('您的包裹已发出，预计明天送达。在「我的订单」里可以查看最新物流。')
  for (const name of ['共情 4 分', '人设 5 分', '逻辑 5 分'])
    await desk.getByRole('button', { name, exact: true }).click()
  await capture('scores')
}

// Called by screenshots.ts after capturing the tenant list. Every conversation
// and permission below belongs to a new tenant in that disposable local app.
export async function captureWorkflows(page: Page, output: string) {
  const slug = 'workflow-' + randomUUID().slice(0, 8)
  const password = randomUUID()
  const prefix = '/t/' + slug
  const viewport = page.viewportSize()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const post = async (path: string, data: object) => {
    const response = await page.request.post(path, { data })
    if (!response.ok()) throw Error('Screenshot setup failed at ' + path + ' (' + response.status() + ')')
    return response.json()
  }
  const capture = async (file: string) => {
    await page.mouse.move(0, 0)
    await page.locator('.sidebar nav').waitFor()
    await page.locator('.notice').waitFor({ state: 'detached' })
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ animations: 'disabled', path: join(output, file + '.png') })
  }
  await post('/api/tenants', { slug, name: '松林数码', password })
  await post(prefix + '/api/auth/login', { name: 'admin', password })
  try {
    await page.setViewportSize({ width: 1440, height: 980 })
    for (const [name, channel, text] of [
      ['林晓雨', 'chat', '请查一下订单 SC20260519 的物流'],
      ['陆晨', 'voice', '耳机保修多久'],
      ['江宁', 'chat', '请取消订单 SC20260518'],
      ['何远', 'avatar', '可以开电子发票吗'],
      ['叶澜', 'chat', '请帮我转接人工客服'],
      ['周可', 'voice', '查一下昨天的订单'],
    ]) {
      const { id } = await post(prefix + '/api/sessions', { name, channel, agentId: 'mia' })
      await post(prefix + '/api/sessions/' + id + '/messages', { text })
    }
    await page.goto(prefix + '/studio#overview')
    await button('助手搭建').click()
    await dialog
      .getByLabel('配置需求')
      .fill('大盘只看近24小时活跃会话、意图承接率、意图完成率、待审批任务、人工接待占比')
    await button('预览大盘').click()
    await dialog.locator('[data-preview=handoff]').waitFor()
    await capture('dashboard-preview')
    await button('取消').click()

    // A placeholder endpoint without credentials. Stop before any test send.
    await post(prefix + '/api/connections', {
      id: 'warehouse',
      name: '门店库存服务',
      kind: 'http',
      url: 'https://warehouse.example.invalid',
      auth: 'none',
      enabled: true,
    })
    await page.setViewportSize({ width: 1440, height: 1080 })
    await page.goto(prefix + '/studio#capabilities')
    await button('HTTP 接入').click()
    await dialog.getByLabel('能力名称').fill('门店库存查询')
    await dialog.getByLabel('能力标识').fill('stock.lookup')
    await dialog.getByLabel('连接器', { exact: true }).selectOption('warehouse')
    await dialog.getByLabel('相对路径').fill('/inventory')
    await button('保存能力').click()
    await button('能力授权').click()
    await dialog.getByRole('checkbox', { name: /门店库存查询/ }).check()
    await button('保存智能体').click()
    await button('绑定意图').click()
    await dialog.getByLabel('意图名称').fill('查询库存')
    await dialog.getByLabel('意图标识').fill('stock.query')
    await dialog.getByLabel('关键词').fill('门店还有库存吗，门店存货')
    await button('保存意图').click()
    await page.getByRole('button', { name: '沙盒试聊', disabled: false }).waitFor()
    const registered = page.locator('button.st-cap').filter({ hasText: 'stock.lookup' })
    await registered.waitFor()
    const bounds = await registered.boundingBox()
    if (!bounds || bounds.y + bounds.height > page.viewportSize()!.height)
      throw Error('Registered capability is outside the documentation viewport')
    await capture('connector-rehearsal')

    await post(prefix + '/api/evidence/import', {
      run: '售后服务 · 呼入抽检',
      rows: [
        ['物流单什么时候能送到？', 'logistics.query', 'order.query'],
        ['这副耳机还在质保期吗？', 'knowledge.query', 'unknown'],
        ['能帮我转人工客服吗？', 'human.transfer', 'human.transfer'],
        ['我想修改收货地址', 'order.address', 'order.address'],
        ['查一下昨天的订单', 'order.query', 'order.query'],
        ['申请退款需要多久？', 'order.refund', 'order.refund'],
      ].map(([userText, expectedIntent, intent], i) => ({
        sampleId: 'CALL-10' + (18 + i),
        userText,
        expectedIntent,
        intent,
      })),
    })
    await page.setViewportSize({ width: 1440, height: 980 })
    await page.goto(prefix + '/studio#evaluations?tab=evidence')
    await button('转回归用例').click()
    await button('选中前 6 条').click()
    await button('沙盒试跑').click()
    await dialog.locator('.rg-result').waitFor()
    await capture('regression-review')

    const { id } = await post(prefix + '/api/sessions', { name: '林晓雨', agentId: 'mia', channel: 'voice' })
    for (const text of ['取消订单 SC20260518', '查物流 SC20260519', '继续取消订单']) {
      await post(prefix + '/api/sessions/' + id + '/messages', { text })
    }
    const state: State = await (await page.request.get(prefix + '/api/state')).json()
    const turn = state.sessions.find((s) => s.id === id)!.messages.findLast((m) => m.role === 'user')!
    await page.setViewportSize({ width: 1440, height: 1080 })
    await page.goto(prefix + '/studio#quality/' + turn.id + '?tab=metrics')
    await button('分支回放').click()
    const replay = page.getByRole('dialog', { name: '分支回放' })
    await replay.getByLabel('本轮改写').fill('查订单 SC20260519')
    await button('沙盒回放').click()
    await replay.getByRole('article', { name: '改写后' }).waitFor()
    await capture('branch-replay')
  } finally {
    if (viewport) await page.setViewportSize(viewport)
    await page.goto('/studio#overview')
  }
}
