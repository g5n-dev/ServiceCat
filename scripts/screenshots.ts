// Render documentation from an isolated local workspace with synthetic data.
import { chromium } from '@playwright/test'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { captureWorkflows, captureWorkspace } from './screenshots-workflows.ts'
import { createApp } from '../server/app.ts'

const dir = mkdtempSync(join(tmpdir(), 'sc-docs-'))
delete process.env.SERVICECAT_ADMIN_PASSWORD
const service = await createApp({ dataDir: dir, detect: false })
service.app.use(express.static('dist'))
service.app.get('/{*path}', (_req, res) => res.sendFile('index.html', { root: 'dist' }))
const server = service.app.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
const browser = await chromium.launch({
  args: ['--no-proxy-server'],
  channel: process.env.PW_CHANNEL || 'chrome',
})
async function render() {
  const workspace = process.argv.includes('--workspace')
  const output = workspace ? 'docs/showcase' : 'docs/screenshots'
  mkdirSync(output, { recursive: true })
  const page = await browser.newPage({
    baseURL: url,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: workspace ? 3 : 1,
    locale: 'zh-CN',
  })
  const request = page.request
  async function post(path: string, data: object, method = 'POST') {
    const r = await request.fetch('/api/' + path, { method, data })
    if (!r.ok()) throw Error(path + ' failed')
    return r.json()
  }
  await post('auth/login', {
    name: 'admin',
    password: readFileSync(join(dir, 'admin-password'), 'utf8').trim(),
  })
  if (workspace) return captureWorkspace(page, output)
  if (process.argv.includes('--workflows')) return captureWorkflows(page, output)
  const articles = [
    ['会员积分规则', '积分有效期为一年。积分可在会员中心兑换礼品。', '积分,兑换,会员'],
    ['发票开具指南', '完成订单后，前往「我的订单」申请电子发票。', '电子发票,开票'],
    ['售后维修服务', '请保留购买凭证和商品序列号，在线联系客服登记维修。', '售后,维修'],
    ['退换货时效', '签收后七日内可在线申请退换货。', '退换货,时效'],
  ]
  for (const [index, [title, content, keywords]] of articles.entries())
    await post(
      'knowledge/tenant/documents/doc' + index,
      { title, content, keywords: keywords.split(','), publish: index !== 2 },
      'PUT',
    )
  for (const [name, slug] of [
    ['拾光数码', 'shiguang'],
    ['栖木家居', 'qimu'],
  ])
    await post('tenants', { name, slug, password: randomUUID() })
  const capture = async (name: string, route: string, selector: string) => {
    await page.mouse.move(0, 0)
    await page.goto('/studio#' + route)
    await page.locator(selector).first().waitFor({ timeout: 8000 })
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(300)
    await page.screenshot({ animations: 'disabled', path: output + '/' + name + '.png' })
  }
  await capture('knowledge-map', 'knowledge?tab=ontology', '.ks-star')
  await page.locator('.ks-head select').click()
  if (
    await page.locator('.ks-head select').evaluate((el) => getComputedStyle(el).appearance === 'base-select')
  )
    await page.screenshot({ animations: 'disabled', path: output + '/knowledge-menu.png' })
  await page.keyboard.press('Escape')
  await page.locator('.theme-quick').click()
  await page.waitForTimeout(300)
  await page.screenshot({ animations: 'disabled', path: output + '/knowledge-map-dark.png' })
  await page.locator('.theme-quick').click()
  await page.setViewportSize({ width: 320, height: 730 })
  await page.locator('.ks-space').scrollIntoViewIfNeeded()
  await page.screenshot({ animations: 'disabled', path: output + '/knowledge-map-mobile.png' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await capture('date-fields', 'quality?tab=metrics', '.df-period select')
  await page.locator('.df-period select').selectOption('custom')
  await page.locator('.df-range').waitFor()
  await page.screenshot({ animations: 'disabled', path: output + '/date-fields.png' })
  const dateOffset = (days: number) => {
    const day = new Date()
    day.setDate(day.getDate() + days)
    return day.toLocaleDateString('sv-SE')
  }
  await page.getByLabel('开始日期').fill(dateOffset(-6))
  await page.getByLabel('结束日期').fill(dateOffset(0))
  await page.locator('.df-trigger').last().click()
  await page.locator('.df-calendar:popover-open .df-today').waitFor()
  await page.screenshot({ animations: 'disabled', path: output + '/calendar.png' })
  await page.keyboard.press('Escape')
  const evRoute = 'evaluations?tab=evidence'
  await capture('evidence-example', evRoute, '.ev-welcome')
  const examples = [
    ['我的包裹到哪里了', '物流查询', '1,2'],
    ['帮我改收货地址', '修改地址', '1,3'],
    ['这件可以退吗', '退货', '2,1'],
    ['我要开电子发票', '发票', '3,1'],
    ['找人工客服', '转人工', '0'],
    ['查一下包裹', '物流', '1,1'],
  ]
  for (const [n, run] of ['线上版本 · 12.08', '候选版本 · 12.15'].entries()) {
    await post('evidence/import', {
      run,
      rows: examples.map(([reference, expectedIntent, expectedIvrPath], i) => ({
        sampleId: (i === 5 ? 'group-' + n + '-' : 'CS-00') + (i + 1),
        userEndMs: 5000,
        asrFinalMs: 5000 + (n ? 150 : 200) + i * 15,
        playStartMs: 5000 + (n ? 600 : 723) + i * 30,
        success: n ? i !== 2 : i > 1,
        reply: [
          n ? '您的包裹已到杭州转运中心，预计明天下午送达。' : '已发出，请直接找商家查询。',
          '请在订单详情填写新地址。',
          '请直接找商家。',
          '在我的订单里申请开票，选择发票抬头。',
          '正在为您转接客服。',
          '请提供订单编号，我来查询。',
        ][i],
        responseMs: 340 + i * 10,
        intentMs: 5400 + i * 30,
        tool: i === 0 ? 'logistics.query' : undefined,
        ttsStartMs: 5500 + i * 20,
        expectedIvrPath,
        ivrPath: !n && i === 2 ? '2,3' : expectedIvrPath,
        ivrStartMs: 1000,
        ivrEndMs: 2000 + 50 * n + 50 * i,
        transcript: !n && i === 1 ? reference.slice(1) : reference,
        reference,
        intent: n || i !== 2 ? expectedIntent : '咨询',
        expectedIntent,
        expectedInterrupt: i % 2 === 0,
        interrupted: !n && i === 2 ? false : i % 2 === 0,
      })),
    })
  }
  await post('evidence/rules/publish', {
    base: null,
    note: '试行物流回复时限与退款话术要求',
    gates: [
      {
        key: 'playStartMs',
        name: '用户停说至实际起播',
        layer: '端到端',
        unit: 'ms',
        stat: 'p95',
        scope: 'b',
        op: 'lte',
        target: 800,
        minN: 5,
      },
      {
        key: 'ivrEndMs',
        name: '导航耗时',
        layer: 'IVR',
        unit: 'ms',
        stat: 'value',
        scope: 'delta',
        op: 'lte',
        target: 20,
        minN: 5,
      },
    ],
    checks: [
      {
        id: randomUUID(),
        name: '说明退货流程',
        type: 'includes',
        value: '退货申请\n退货入口',
        whenIntent: '退货',
      },
      { id: randomUUID(), name: '避免推诿', type: 'excludes', value: '直接找商家\n不归我管' },
    ],
  })
  await page.reload()
  await capture('evidence', evRoute, '.ev-runs ~ .ev-body .ev-table')
  await page.getByRole('button', { name: 'AI 小助手', exact: true }).click()
  await page.getByRole('dialog', { name: 'AI 小助手' }).waitFor()
  await page.getByRole('button', { name: '查看本地候选' }).click()
  await page.locator('.ev-pairs .btn.primary').first().waitFor()
  await page.screenshot({ animations: 'disabled', path: output + '/evidence-links.png' })
  await page.locator('.ev-tabs').getByRole('button', { name: '回复质检' }).click()
  await page.getByRole('button', { name: /运行本页规则 6/ }).click()
  await page.locator('.rc-review').first().getByText('已记录').waitFor()
  await page.locator('.notice').waitFor({ state: 'hidden' })
  await page.screenshot({ animations: 'disabled', path: output + '/reply-checks.png' })
  await page.locator('.ev-tabs').getByRole('button', { name: '偏好对齐' }).click()
  await page.locator('.pl-answer').first().waitFor()
  await page.screenshot({ animations: 'disabled', path: output + '/preference.png' })
  await page.locator('.er-bar').getByRole('button', { name: '评测规则' }).click()
  await page.getByLabel('修改原因').waitFor()
  await page.screenshot({ animations: 'disabled', path: output + '/evidence-rules.png' })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await page.locator('.ev-graph-canvas').waitFor()
  await page.locator('.ev-graph').scrollIntoViewIfNeeded()
  await page.screenshot({ animations: 'disabled', path: output + '/evidence-mobile.png' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await capture('sessions', 'sessions/SC-8216', '.result-card')
  await page.keyboard.press('Control+k')
  const search = page.getByRole('dialog').getByRole('textbox')
  await search.fill('转运中心')
  await page.locator('.command .message-hit').first().waitFor()
  await search.press('Enter')
  await page.locator('.transcript [data-match] .bubble').first().waitFor()
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ animations: 'disabled', path: output + '/message-link.png' })
  await capture('cards', 'cards/logistics.query', '.cd-preview .result-card')
  await capture('knowledge', 'knowledge', '.kb-grid')
  await post(
    'knowledge/tenant/documents/doc0',
    {
      title: '会员积分规则',
      keywords: ['积分', '兑换', '会员'],
      content: '积分自获取之日起一年内有效。进入会员中心查看到期时间，并在到期前兑换礼品。',
    },
    'PUT',
  )
  await page.getByRole('button', { name: '审核草稿（2）' }).click()
  const review = page.getByRole('dialog', { name: '审核知识草稿' })
  await review.getByText('查看当前生效内容').click()
  await review.getByLabel('选择会员积分规则').check()
  await page.screenshot({ animations: 'disabled', path: output + '/knowledge-review.png' })
  await review.getByRole('button', { name: '取消' }).click()
  await capture('tenants', 'tenants', '[data-slug=shiguang]')
  await capture('interruptions', 'voice?tab=interruptions', '.content input')
  await capture('voice', 'voice', '.voice-stage')
  await page.setViewportSize({ width: 1366, height: 640 })
  await capture('simulator-compact', 'simulator?tab=phone', '.voice-footer form')
  await page.setViewportSize({ width: 720, height: 320 })
  await capture('voice-landscape', 'voice', '.voice-footer form')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.locator('.voice-stage header').waitFor()
  await page.getByRole('button', { name: '关闭自动朗读' }).click()
  const input = page.locator('.voice-footer input')
  await input.fill('请查询订单 SC20260519 的物流')
  await input.press('Enter')
  await page.locator('.meteor').first().waitFor({ timeout: 5000 })
  await page.waitForTimeout(560)
  await page.screenshot({ animations: 'disabled', path: output + '/meteor.png' })
  // Keep tuning screenshots on the same isolated dataset as the other examples.
  const demo = await post('sessions', { agentId: 'mia', name: '许文静' })
  for (const text of ['查一下昨天的订单', '帮我取消昨天的订单', '请问退款需要哪些材料？'])
    await post('sessions/' + demo.id + '/messages', { text })
  const rows = await (await request.get('/api/state')).json()
  const first = rows.sessions.find((s: { id: string }) => s.id === demo.id).messages[2]
  await post('badcases', {
    sessionId: demo.id,
    messageId: first.id,
    cause: 'answer',
    outcome: '明确说明审批通过前不会取消订单。',
    notes: '核对人工审批前的承接话术。',
    expected: 'order.cancel',
    owner: '客服运营',
    status: 'review',
  })
  await post('badcases', {
    agentId: 'mia',
    text: '可以给我看看之前买的东西吗',
    observed: 'unknown',
    expected: 'order.query',
    cause: 'intent',
    owner: '客服运营',
    outcome: '识别为订单查询并追问订单编号。',
    notes: '增加口语化测试。',
    status: 'fixing',
  })
  await page.goto('/studio#intents')
  await page.getByRole('button', { name: '优先级管理', exact: true }).click()
  await page.getByLabel('父意图 · 取消订单', { exact: true }).selectOption('order.query')
  await page.getByLabel('优先级 · 订单查询', { exact: true }).fill('65')
  const compound = '查一下昨天的订单，没发货就取消，另外营业时间'
  await page.locator('.ip-preview textarea').fill(compound)
  await page.getByRole('button', { name: '预览排序' }).click()
  await page.locator('.ip-results li').nth(2).waitFor({ timeout: 5000 })
  await page.screenshot({ animations: 'disabled', path: output + '/intent-priority.png' })
  await page.getByRole('button', { name: '保存全部', exact: true }).click()
  await page.locator('.ip-preview').waitFor({ state: 'detached' })
  const another = await post('sessions', { agentId: 'mia', name: '徐锦' })
  for (const text of ['帮我查一下物流', '营业时间', 'SC20260519', compound])
    await post('sessions/' + another.id + '/messages', { text })
  await page.getByText('已保存意图优先级与层级', { exact: true }).waitFor({ state: 'hidden' })
  const rowsNow = await (await request.get('/api/state')).json()
  const example = rowsNow.sessions
    .find((s: { id: string }) => s.id === another.id)
    .messages.find((m: { text: string }) => m.text === compound)
  const item = await post('badcases', {
    sessionId: another.id,
    messageId: example.id,
    cause: 'intent',
    expected: 'order.query → order.cancel → knowledge.query',
    owner: '客服运营',
    status: 'review',
    outcome: '核实发货状态后等待取消审批，营业时间可独立回复。',
    notes: '验证多意图顺序。',
  })
  for (const c of [item, ...rowsNow.badCases])
    await post('badcases/' + c.id + '/retest', { updatedAt: c.updatedAt })
  await capture('badcases', 'quality?tab=cases', '.bc-board')
  await capture('turns', 'quality?tab=metrics', '.tm-item')
  await page.locator('.tm-item').filter({ hasText: compound }).first().click()
  await page.locator('.tm-timeline').waitFor()
  await page.mouse.move(0, 0)
  await page.screenshot({ animations: 'disabled', path: output + '/turn-case.png' })
  await page.getByRole('button', { name: '上一轮', exact: true }).click()
  await page.getByRole('button', { name: '标记问题' }).click()
  await page.getByRole('button', { name: '回复质量', exact: true }).click()
  await page.getByLabel('期望结果').fill('先说明包裹已发货，再给出当前位置和预计送达时间。')
  await page.mouse.move(0, 0)
  await page.screenshot({ animations: 'disabled', path: output + '/turn-feedback.png' })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  const check = await post('sessions', { agentId: 'mia', name: '许清' })
  await post('sessions/' + check.id + '/messages', { text: '请问营业时间？' })
  await post('sessions/' + check.id + '/messages', { text: compound })
  await page.getByLabel('搜索轮次').fill(check.id)
  await page.locator('.tm-item').filter({ hasText: compound }).click()
  await page.getByRole('button', { name: '试跑当前规则' }).click()
  await page.locator('.td-trial').waitFor()
  await page.mouse.move(0, 0)
  await page.screenshot({ animations: 'disabled', path: output + '/turn-detail.png' })
  await page.keyboard.press('Escape')
  await page.goto('/studio#quality?tab=scripts')
  await page.getByRole('button', { name: '等待承接', exact: true }).click()
  await page.getByLabel('编辑话术').fill('{customer}，我正在为您核对订单信息，请稍等。')
  await page.locator('.ps-sample.is-draft').waitFor()
  await page.screenshot({ animations: 'disabled', path: output + '/prompts.png' })
  await page.goto('/studio#quality?tab=policy')
  await page.getByLabel('实验名称').fill('订单服务 · 严格置信度')
  await page.getByLabel('最低置信度').fill('0.97')
  await page.getByRole('button', { name: '运行对比', exact: true }).click()
  await page.locator('.pc-case').first().waitFor()
  await page.waitForTimeout(360)
  await page
    .locator('.page-head')
    .first()
    .evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }))
  await page.screenshot({ animations: 'disabled', path: output + '/policy-comparison.png' })
  const firstReport = (await (await request.get('/api/state')).json()).policyReports[0]
  const setup = await (await request.get('/api/quality/automation')).json()
  const config = {
    ...setup.config,
    enabled: true,
    lookbackHours: 48,
    sampleRate: 40,
    rules: ['unmatched', 'lowConfidence', 'failure', 'slow'],
    retest: true,
    confidence: 90,
    thresholds: { ...setup.config.thresholds, maxBlockedRate: 5, maxApprovalRate: 50, maxCallsPerCase: 2 },
  }
  const nextReport = await post('quality/compare', {
    name: '订单服务 · 调整置信度',
    policy: { ...firstReport.candidate, minConfidence: 0.86 },
    parentId: firstReport.id,
  })
  const settings = await post('quality/automation', {
    revision: setup.revision,
    config: { ...config, reportId: nextReport.id },
  })
  await post('quality/automation/run', { revision: settings.revision })
  await page.goto('/studio#quality?tab=automation')
  await page.locator('.qa-run').first().waitFor()
  await page.mouse.move(0, 0)
  await page.screenshot({ animations: 'disabled', path: output + '/quality-automation.png' })
  await page.getByRole('button', { name: '查看实验', exact: true }).first().click()
  await page.locator('.exp-overview').waitFor()
  await page.getByLabel('选择对照实验').selectOption(firstReport.id)
  await page.locator('.exp-paired').waitFor()
  await page.screenshot({ animations: 'disabled', path: output + '/experiment-detail.png' })
  await page.getByLabel('选择对照实验').evaluate((el) => el.blur())
  await page.locator('.pc-case-head').first().click()
  await page.locator('.exp-choose').evaluate((el) => el.scrollIntoView({ block: 'start' }))
  await page.mouse.move(0, 0)
  await page.screenshot({ animations: 'disabled', path: output + '/experiment-samples.png' })
  const compareIds: string[] = []
  for (const [name, second, third] of [
    ['许宁', '查一下昨天的订单', '我想取消这笔订单'],
    ['周明远', '帮我查物流', 'SC20260519'],
    ['顾雨晴', '查一下昨天的订单', '营业时间'],
    ['韩松', '查询 SC20260519 的物流', '我想了解运费'],
  ]) {
    const { id } = await post('sessions', { name, agentId: 'mia' })
    compareIds.push(id)
    for (const text of [second, '发票怎么开', third]) await post('sessions/' + id + '/messages', { text })
  }
  const compareRoute = (n: number) =>
    'sessions/' + encodeURIComponent(compareIds.slice(0, n).join(',')) + '?tab=compare'
  await page.goto('/studio#' + compareRoute(3))
  await page.locator('.scmp-board').waitFor()
  await page.evaluate(() => document.fonts.ready)
  const screenshot = async (name: string) => {
    await page.mouse.move(0, 0)
    await page.waitForTimeout(260)
    await page.screenshot({ animations: 'disabled', path: output + '/' + name + '.png' })
  }
  await screenshot('session-overview')
  const reviewerPassword = randomUUID()
  await post('auth/users', { name: '赵敏', role: 'agent', password: reviewerPassword })
  await post('auth/users', { name: '周晨', role: 'operator', password: reviewerPassword })
  await page.getByRole('button', { name: '分发评测', exact: true }).click()
  const dispatch = page.getByRole('dialog', { name: '分发评测' })
  await dispatch.getByLabel('挑战名称').fill('订单与开票 · 专项盲评')
  await dispatch.getByRole('button', { name: '双人盲评' }).click()
  for (const name of ['admin', '赵敏', '周晨'])
    await dispatch.getByRole('checkbox', { name: new RegExp(name) }).check()
  await screenshot('challenge-dispatch')
  await dispatch.getByRole('button', { name: '确认分发' }).click()
  await page.locator('.ch-line').first().waitFor()
  await screenshot('challenge-detail')
  await page.getByRole('button', { name: /开始挑战/ }).click()
  await page.locator('.chp-conversation').waitFor()
  await screenshot('challenge-play')
  await page.keyboard.press('1')
  await page.getByText('题目 02', { exact: true }).waitFor()
  await page.keyboard.press('2')
  await page.getByRole('button', { name: '意图错误', exact: true }).click()
  await screenshot('challenge-issue')
  await page.getByRole('button', { name: '提交并继续', exact: true }).click()
  await page.getByText('题目 03', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '全部挑战', exact: true }).click()
  await page.locator('.ch-run').first().waitFor()
  await screenshot('challenge-hub')
  const challengeId = (await (await request.get('/api/challenges')).json()).missions[0].id
  const route = '/api/challenges/' + challengeId
  for (const name of ['赵敏', '周晨']) {
    const peer = await browser.newContext({ baseURL: url })
    try {
      const auth = await peer.request.post('/api/auth/login', { data: { name, password: reviewerPassword } })
      const owner = (await auth.json()).user.id
      const sample: import('../challenges.ts').Mission = await (await peer.request.get(route)).json()
      const work = sample.items.filter((item) => item.assigned.includes(owner))
      for (const [i, item] of work.slice(0, name === '赵敏' ? 5 : 4).entries()) {
        const fail = item.input.text.includes('发票')
        const data = {
          itemId: item.id,
          verdict: fail ? 'fail' : 'pass',
          issue: fail ? (name === '赵敏' && i === 2 ? 'answer' : 'intent') : undefined,
          activeMs: (name === '赵敏' ? 4000 : 3200) + i * 530,
        }
        if (!(await peer.request.post(route + '/vote', { data })).ok()) throw Error('Review failed')
      }
    } finally {
      await peer.close()
    }
  }
  await page.goto('/studio#quality?tab=annotations')
  await page.locator('button.an-row').first().waitFor()
  await screenshot('annotation-stats')
  await page.locator('button.an-row').first().click()
  await page.locator('.an-ledger').waitFor()
  await screenshot('annotation-detail')
  await page.keyboard.press('Escape')
  await captureWorkflows(page, output)
  await page.goto('/studio#capabilities')
  await page.locator('.connector-shortcuts').waitFor()
  await screenshot('connectors')
  await page.getByRole('button', { name: '对外服务', exact: true }).click()
  await page.locator('.entry-docs').waitFor()
  await screenshot('entry-settings')
  await page.keyboard.press('Escape')
  await page.goto('/studio#models?tab=connect')
  await page.locator('.mg-quick').waitFor()
  await screenshot('model-connect')
  await page.goto('/studio#' + compareRoute(3))
  await page.locator('.scmp-board').waitFor()
  await page.getByRole('button', { name: '全部展开' }).click()
  await page.evaluate(() => document.fonts.ready)
  await page.mouse.move(0, 0)
  await page.screenshot({ animations: 'disabled', path: output + '/session-compare.png' })
  await page.getByRole('button', { name: '选择会话', exact: true }).click()
  await page.locator('.session-picker').waitFor()
  await page.screenshot({ animations: 'disabled', path: output + '/session-picker.png' })
  await page.keyboard.press('Escape')
  await page.goto('/studio#' + compareRoute(4))
  await page.getByRole('button', { name: '展开耗时' }).click()
  await page.screenshot({ animations: 'disabled', path: output + '/session-speed.png' })
  await page.goto('/chat')
  await page.getByRole('button', { name: '以访客身份咨询' }).click()
  await page.getByLabel('输入消息').fill('请查询订单 SC20260519 的物流')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.locator('.portal .result-card').waitFor({ timeout: 5000 })
  await page.screenshot({ animations: 'disabled', path: output + '/customer.png' })
  await page.goto('/studio#voice')
  await page.locator('.topbar .pref-trigger').click()
  await page.getByRole('radio', { name: '紫罗兰' }).check()
  await page.getByRole('radio', { name: '深色' }).check()
  await page.waitForTimeout(320)
  await page.screenshot({ animations: 'disabled', path: output + '/preferences.png' })
  await page.getByRole('radio', { name: 'English' }).check()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Start call', exact: true }).waitFor()
  await page.evaluate(() => document.fonts.ready)
  await page.locator('.v-status').click()
  await page.screenshot({ animations: 'disabled', path: output + '/voice-en.png' })
}
try {
  await render()
} finally {
  await browser.close()
  server.closeAllConnections()
  server.close()
  service.close()
  rmSync(dir, { recursive: true, force: true })
}
