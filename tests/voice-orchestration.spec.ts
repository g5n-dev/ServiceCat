import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import express from 'express'
import { test, expect, type Page } from '@playwright/test'
import type { State } from '../shared.ts'
import { newWorkspace } from './commitFixture.ts'
import { defaultOrchestration } from '../voiceOrchestration.ts'

async function capture(page: Page, name: string) {
  if (!process.env.SERVICECAT_VOICE_SHOTS) return
  await page.evaluate(async () => {
    await document.fonts.ready
    document.querySelector('.page')?.scrollTo({ top: 0, behavior: 'instant' })
  })
  await page.screenshot({ path: 'artifacts/voice-orchestration/' + name + '.png', animations: 'disabled' })
}

async function workspace(page: Page, baseUrl = 'http://127.0.0.1:4321/v1') {
  const { prefix } = await newWorkspace(page)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const create = async (name: string, model: string): Promise<string> => {
    const result = await page.request.post(api + '/models', {
      data: { name, model, baseUrl, kind: 'chat', provider: 'openai', stream: true },
    })
    expect(result.status()).toBe(201)
    return (await result.json()).id
  }
  const planner = await create('对话主模型', 'planner')
  const fast = await create('轻量分类模型', 'fast')
  const agent = async () => (await state()).agents[0]
  const studio = prefix + '/studio#agents/' + (await agent()).id + '?tab=orchestration'
  const button = (name: string) => page.locator('.page').getByRole('button', { name, exact: true })
  const node = (key: string) => page.locator('.vg-node[data-node=' + key + ']')
  return { errors, state, api, prefix, planner, fast, agent, studio, button, node }
}

test('在画布上编辑双路，预演分支与审批，验证保存、还原、权限和移动端布局', async ({
  page,
  browser,
  baseURL,
}) => {
  const { errors, api, agent, state, studio, planner, fast, button, node } = await workspace(page)
  await page.goto(studio)
  await expect(page.locator('.vg-node')).toHaveCount(7)
  const enabled = page.getByRole('switch', { name: '双路协作' })
  const save = button('保存编排')
  await expect(enabled).not.toBeChecked()
  await expect(node('reflex')).toHaveAttribute('data-state', 'disabled')
  await enabled.click()
  await expect(save).toBeDisabled()
  await button('定位节点').click()
  const main = page.getByRole('combobox', { name: '规划主模型' })
  await main.selectOption(planner)
  await node('reflex').click()
  const classifier = page.getByRole('combobox', { name: '反射模型' })
  await expect(classifier.locator('option[value="' + planner + '"]')).toBeDisabled()
  await classifier.selectOption(fast)
  const timeout = page.getByRole('spinbutton', { name: '反射超时' })
  await timeout.fill('49')
  await expect(save).toBeDisabled()
  await classifier.selectOption('')
  await expect(save).toBeEnabled()
  await classifier.selectOption(fast)
  await expect(timeout).toHaveValue('400')
  await timeout.fill('320')
  await page.locator('.vs-cues summary').click()
  await expect(page.locator('.vs-cues input')).toHaveCount(28)
  await page.getByRole('checkbox', { name: '犹豫' }).uncheck()
  await expect(node('reflex')).toContainText('27 / 28')
  await button('撤销修改').click()
  await expect(node('reflex')).toContainText('28 / 28')
  await button('重做修改').click()
  await expect(node('reflex')).toContainText('27 / 28')
  await page.locator('.vs-cues summary').click()
  await capture(page, 'studio')
  await node('context').click()
  await page.getByRole('spinbutton', { name: '规划层历史消息数' }).fill('')
  await expect(node('context')).not.toContainText('NaN')
  await expect(save).toBeDisabled()
  await page.getByRole('spinbutton', { name: '规划层历史消息数' }).fill('4')
  await node('merge').click()
  await page.getByRole('spinbutton', { name: '接话等待' }).fill('130')
  await button('运行预演').click()
  await expect(page.locator('.vs-result')).toContainText('先接话，再给出正式回答')
  await expect(page.locator('.vs-result blockquote')).toContainText('130 ms')
  await expect(page.locator('[data-link="reflex-merge"]')).toHaveAttribute('data-off', 'false')
  await capture(page, 'preview')
  await page.getByRole('spinbutton', { name: '模拟回答就绪' }).fill('120')
  await button('运行预演').click()
  await expect(page.locator('.vs-result')).toContainText('正式回答先到，省略接话')
  await button('查看预演路径').click()
  await expect(page.locator('[data-link="context-reflex"]')).toHaveAttribute('data-off', 'false')
  await expect(page.locator('[data-link="reflex-merge"]')).toHaveAttribute('data-off', 'true')
  await expect(page.locator('[data-link="planner-merge"]')).toHaveAttribute('data-off', 'false')
  await page.getByRole('spinbutton', { name: '模拟回答就绪' }).fill('720')
  await page.getByRole('spinbutton', { name: '模拟反射耗时' }).fill('600')
  await button('运行预演').click()
  await expect(page.locator('.vs-result')).toContainText('分类超时')
  await expect(node('reflex')).toHaveAttribute('data-state', 'warn')
  await button('订单变更').click()
  await button('运行预演').click()
  await expect(node('business')).toHaveAttribute('data-state', 'active')
  await expect(page.locator('.vs-result')).toContainText('需审批')
  await expect(node('reflex')).toHaveAttribute('data-state', 'skipped')
  expect((await state()).tasks).toEqual([])
  expect((await state()).sessions).toEqual([])
  await button('返回配置图').click()
  await expect(save).toBeEnabled()
  await save.click()
  await expect.poll(agent).toMatchObject({
    modelId: planner,
    voiceOrchestration: { reflexModelId: fast, delayMs: 130, timeoutMs: 320, historyLimit: 4 },
  })
  await page.reload()
  await expect(enabled).toBeChecked()
  await expect(classifier).toHaveValue(fast)
  await expect(node('reflex')).toContainText('27 / 28')
  const credentials = { name: 'viewer', password: randomUUID() }
  expect(
    (await page.request.post(api + '/auth/users', { data: { ...credentials, role: 'operator' } })).status(),
  ).toBe(201)
  const operator = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
    colorScheme: 'dark',
  })
  try {
    expect((await operator.request.post(api + '/auth/login', { data: credentials })).ok()).toBeTruthy()
    const staff = await operator.newPage()
    await staff.goto(studio)
    await expect(staff.getByRole('switch', { name: '双路协作' })).toBeDisabled()
    await expect(staff.getByRole('combobox', { name: '反射模型' })).toBeDisabled()
    await staff.locator('.vs-cues summary').click()
    await expect(staff.locator('.vs-cues legend button').first()).toBeDisabled()
    await staff.locator('.vs-cues summary').click()
    await expect(staff.locator('.vg-map')).toHaveAttribute('data-small', 'true')
    await expect(staff.locator('.vg-node')).toHaveCount(7)
    expect(await staff.locator('.vs-page').evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThan(2)
    await capture(staff, 'mobile')
  } finally {
    await operator.close()
  }
  await enabled.click()
  await save.click()
  await expect.poll(async () => !!(await agent()).voiceOrchestration).toBe(false)
  expect(errors).toEqual([])
})

async function speech(page: Page) {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream
    Object.defineProperty(window, 'SpeechRecognition', {
      value: class {
        onresult!: (data: unknown) => void
        receive = (event: Event) =>
          this.onresult({
            resultIndex: 0,
            results: [
              {
                0: { transcript: (event as CustomEvent).detail, confidence: 0.96 },
                length: 1,
                isFinal: true,
              },
            ],
          })
        start() {
          window.addEventListener('speak-test', this.receive)
        }
        abort() {
          window.removeEventListener('speak-test', this.receive)
        }
      },
    })
    let current: SpeechSynthesisUtterance | undefined
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        speak(utterance: SpeechSynthesisUtterance) {
          current = utterance
          document.body.dataset.spoken = (document.body.dataset.spoken || '') + utterance.text + '|'
          current.dispatchEvent(new Event('start'))
        },
        cancel() {
          current = undefined
        },
        pause() {},
        resume() {},
      },
    })
    window.addEventListener('finish-test', () => {
      const ended = current
      current = undefined
      ended?.dispatchEvent(new Event('end'))
    })
  })
  return {
    speak: (detail: string) =>
      page.evaluate((detail) => window.dispatchEvent(new CustomEvent('speak-test', { detail })), detail),
    finish: () => page.evaluate(() => window.dispatchEvent(new Event('finish-test'))),
  }
}

test('访客语音路由经两个本地模型，接话只读一次，链路回看区分片段与正式回答', async ({ page }) => {
  const provider = express().use(express.json())
  const calls: string[] = []
  let complete: (() => void) | undefined
  const core = '可以说说遇到的具体问题吗？'
  provider.post('/v1/chat/completions', (req, res) => {
    const model = req.body.model
    calls.push(model)
    const send = (content: string) => {
      res.type('text/event-stream')
      res.write(
        'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\n',
      )
      res.end('data: {"usage":{"prompt_tokens":31,"completion_tokens":7}}\n\ndata: [DONE]\n\n')
    }
    if (model === 'fast') send('urgent')
    else
      complete = () => {
        complete = undefined
        send(core)
      }
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('测试服务未启动')
    const { state, api, prefix, errors, planner, fast, agent, button, node } = await workspace(
      page,
      'http://127.0.0.1:' + address.port + '/v1',
    )
    const saved = await page.request.post(api + '/agents', {
      data: {
        ...(await agent()),
        modelId: planner,
        voiceOrchestration: { ...defaultOrchestration, reflexModelId: fast, timeoutMs: 2000, delayMs: 15 },
      },
    })
    expect(saved.ok()).toBeTruthy()
    const { speak, finish } = await speech(page)
    await page.goto(prefix + '/chat')
    await page.getByRole('button', { name: '以访客身份咨询' }).click()
    await page.getByRole('button', { name: '语音咨询' }).click()
    await expect(page.getByRole('button', { name: '静音', exact: true })).toBeVisible()
    await speak('我非常着急，请问要怎么办')
    await expect.poll(() => calls.slice().sort()).toEqual(['fast', 'planner'])
    const body = page.locator('body')
    const lead = '我明白您很着急。'
    await expect(body).toHaveAttribute('data-spoken', lead + '|')
    complete!()
    await expect.poll(async () => (await state()).sessions[0].messages.at(-1)?.streaming).toBe(false)
    await expect(body).toHaveAttribute('data-spoken', lead + '|')
    await finish()
    await expect(body).toHaveAttribute('data-spoken', lead + '|' + core + '|')
    await finish()
    const receipts = async () =>
      (await state()).events
        .filter((e) => e.type === 'voice.playback')
        .map((e) => [e.data.part ?? 'reply', e.data.phase])
    await expect.poll(receipts).toEqual([
      ['lead', 'playing'],
      ['lead', 'ended'],
      ['reply', 'playing'],
      ['reply', 'ended'],
    ])
    await speak('取消订单 SC20260518')
    await expect.poll(async () => (await state()).tasks.length).toBe(1)
    expect(calls).toHaveLength(2)
    const session = (await state()).sessions[0]
    const inputs = session.messages.filter((m) => m.role === 'user')
    expect(inputs[0].caseInfo?.voicePair).toMatchObject({ merge: 'bridged', outcome: 'classified' })
    const path = prefix + '/studio#trace/' + session.id + '?view=path&turn=' + inputs[0].id
    await page.goto(path)
    await expect(node('reflex')).toHaveAttribute('data-state', 'active')
    await expect(node('output')).toContainText('浏览器报告播完')
    await expect(page.locator('.vt-timing')).toContainText('先接话，再给出正式回答')
    await capture(page, 'trace')
    await node('reflex').click()
    await expect(page.locator('.vt-detail')).toContainText('fast')
    await expect(page.locator('.vt-detail')).toContainText('紧急')
    await expect(page).toHaveURL(/step=reflex/)
    const file = page.waitForEvent('download')
    await button('导出诊断摘要').click()
    const summary = await (await file).path()
    const raw = await readFile(summary, 'utf8')
    expect(JSON.parse(raw).pair).toMatchObject({
      outcome: 'classified',
      merge: 'bridged',
      classifier: 'model',
    })
    expect(raw).not.toContain(session.id)
    expect(raw).not.toContain('我非常着急')
    const diagnosed = execFileSync(
      process.execPath,
      ['.agents/skills/servicecat-voice-orchestration/scripts/diagnose.mjs', summary],
      { encoding: 'utf8' },
    )
    expect(diagnosed).toContain('模型分类成功')
    expect(diagnosed).toContain('回答 收到播完回执')
    await button('轮次对比').click()
    const table = page.getByRole('table', { name: '轮次对比' })
    await expect(table.locator('tbody tr')).toHaveCount(2)
    await expect(table.locator('tbody tr[aria-current]')).toContainText('轮次 1')
    await expect(table.locator('tbody tr[aria-current]')).toContainText('已采用')
    await expect(table.locator('tbody tr[aria-current]')).toContainText('报告播完')
    await expect(table.locator('tbody tr').first()).toContainText('待审批')
    await capture(page, 'compare')
    const downloadPage = page.waitForEvent('download')
    await page.getByRole('button', { name: /导出本页摘要/ }).click()
    const exported = await (await downloadPage).path()
    const rows = await readFile(exported, 'utf8')
    expect(JSON.parse(rows).reports).toHaveLength(2)
    expect(rows).not.toContain(session.id)
    expect(rows).not.toContain('SC20260518')
    const report = test.info().outputPath('offline.html')
    const batch = execFileSync(
      process.execPath,
      ['.agents/skills/servicecat-voice-orchestration/scripts/diagnose.mjs', '--html', report, exported],
      { encoding: 'utf8' },
    )
    expect(batch).toContain('共 2 份，双路 1 份')
    expect(batch).toContain('检查关联任务与审批')
    const offline = await page.context().newPage()
    try {
      const remote: string[] = []
      offline.on('request', (req) => {
        if (!req.url().startsWith('file:')) remote.push(req.url())
      })
      await offline.goto(pathToFileURL(report).href)
      await expect(offline.locator('details')).toHaveCount(2)
      await expect(offline.locator('details[open] .stages li')).toHaveCount(7)
      await expect(offline.locator('table')).toContainText('P95')
      await expect(offline.locator('body')).not.toContainText(session.id)
      await expect(offline.locator('body')).not.toContainText('SC20260518')
      await offline.setViewportSize({ width: 320, height: 680 })
      await offline.locator('details').last().locator('summary').press('Enter')
      await expect(offline.locator('details').last().locator('.charts')).toBeVisible()
      expect(await offline.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0)
      expect(remote).toEqual([])
    } finally {
      await offline.close()
    }
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.locator('.vt-page').evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThan(2)
    await capture(page, 'compare-mobile')
    await table.getByRole('button', { name: /轮次 2 .*业务执行/ }).click()
    await expect(page).toHaveURL(/step=business/)
    await expect(page.locator('.vt-detail')).toContainText('待审批')
    await capture(page, 'trace-mobile')
    await page.setViewportSize({ width: 1440, height: 900 })
    await button('上一轮').click()
    await button('下一轮').click()
    await expect(node('reflex')).toHaveAttribute('data-state', 'skipped')
    await expect(node('business')).toContainText('待审批')
    await node('business').click()
    await expect(page.locator('.vt-detail')).toContainText('待审批')
    await button('上一轮').click()
    await button('会话 APM').click()
    await expect(page.locator('.apm-utterance')).toContainText(inputs[0].text)
    await button('运行链路图').click()
    await expect(page.locator('.vt-sentence')).toContainText(inputs[0].text)
    await node('reflex').click()
    await page.locator('.vt-events button').first().click()
    await expect(page).toHaveURL(/event=/)
    await button('运行链路图').click()
    await expect(page.locator('.vt-detail')).toHaveAttribute('data-selected', 'reflex')
    await button('语音编排').click()
    await expect(page.getByRole('switch', { name: '双路协作' })).toBeChecked()
    await page.goto(path + '-absent')
    await expect(page.locator('.vt-page')).toContainText('所选轮次或事件已不可用')
    await expect(page.locator('.vg-node')).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    complete?.()
    server.closeAllConnections()
    server.close()
  }
})

test('工作台看板打开本轮运行图，本机播报只在本页展示，刷新后不生成访客回执', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const { speak, finish } = await speech(page)
  await page.goto(prefix + '/studio#voice')
  const board = page.getByRole('region', { name: '对话看板' })
  await page.getByRole('button', { name: '开始对话', exact: true }).click()
  await expect(page.getByRole('button', { name: '关闭麦克风', exact: true })).toBeVisible()
  await speak('你好')
  await expect(page.locator('body')).toHaveAttribute('data-spoken', /.+/)
  await finish()
  await board.getByRole('button', { name: '运行链路图' }).click()
  await expect(page).toHaveURL(/view=path&turn=/)
  await expect(page.locator('.vt-page .vs-indicator')).toContainText('跳转时的本机播报 · 播放完成')
  await expect(page.locator('.vt-page')).not.toContainText('浏览器报告播完')
  await page.reload()
  await expect(page.locator('.vt-page h1')).toHaveText('运行链路图')
  await expect(page.locator('.vt-page')).not.toContainText('跳转时的本机播报')
  const state: State = await (await page.request.get(prefix + '/api/state')).json()
  expect(state.events.some((e) => e.type === 'voice.playback')).toBe(false)
})

test('未接入模型可预演，已变更的配置禁止覆盖。英文窄屏可缩放并在两个视图间切换', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio#agents/mia?tab=orchestration'
  await page.goto(studio)
  const button = (name: string) => page.locator('.page').getByRole('button', { name, exact: true })
  await page.getByRole('switch', { name: '双路协作' }).click()
  await expect(button('保存编排')).toBeDisabled()
  await button('运行预演').click()
  await expect(page.locator('.vs-result')).toContainText('先接话，再给出正式回答')
  await page.locator('[data-node=merge]').click()
  await page.getByRole('spinbutton', { name: '接话等待' }).fill('2001')
  await expect(button('运行预演')).toBeDisabled()
  await button('还原配置').click()
  await page.locator('[data-node=input]').click()
  await page.getByRole('spinbutton', { name: '最低识别置信度' }).fill('0.8')
  await expect(button('保存编排')).toBeEnabled()
  const agent = ((await (await page.request.get(api + '/state')).json()) as State).agents[0]
  const updated = await page.request.post(api + '/agents', {
    data: { ...agent, description: '来自另一编辑器' },
  })
  expect(updated.ok()).toBeTruthy()
  await expect(page.locator('.vs-page')).toContainText('智能体配置已更新')
  await expect(button('保存编排')).toBeDisabled()
  await button('载入最新配置').click()
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await expect(page.locator('.vs-page h1')).toHaveText('Voice orchestration')
  await page.setViewportSize({ width: 360, height: 780 })
  const map = page.locator('.vg-map')
  await expect(map).toHaveAttribute('data-small', 'true')
  await page.locator('.vg-zoom .icon-btn').last().click()
  await expect(page.locator('.vg-zoom')).toContainText('120%')
  await button('120%').click()
  await expect(page.locator('.vg-zoom')).toContainText('100%')
  await capture(page, 'mobile-english')
  await page.goto(prefix + '/studio#trace?view=path')
  await expect(page.locator('.vt-page h1')).toHaveText('Runtime path')
  await expect(page.locator('.vt-page')).toContainText('No turns yet')
  await button('Voice orchestration').click()
  await expect(page.locator('.vs-page h1')).toHaveText('Voice orchestration')
  expect(await page.locator('.vs-page').evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThan(2)
})

test('多页轮次对比只导出当前页，选中旧轮节点后可回到最新轮', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/sessions'
  const { id } = await (await page.request.post(api, { data: { agentId: 'mia', channel: 'voice' } })).json()
  for (let i = 1; i <= 13; i++)
    expect(
      (
        await page.request.post(api + '/' + id + '/messages', { data: { text: '测试话语第' + i + '次' } })
      ).ok(),
    ).toBeTruthy()
  await page.goto(prefix + '/studio#trace/' + id + '?view=path')
  const compare = page.getByRole('button', { name: '轮次对比', exact: true })
  await compare.click()
  const region = page.getByRole('region', { name: '轮次对比' })
  const rows = region.locator('tbody tr')
  await expect(rows).toHaveCount(12)
  await expect(rows.first()).toContainText('轮次 13')
  await region.getByRole('button', { name: '下一页' }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('轮次 1')
  const downloaded = page.waitForEvent('download')
  await region.getByRole('button', { name: /导出本页摘要/ }).click()
  const raw = await readFile(await (await downloaded).path(), 'utf8')
  expect(JSON.parse(raw).reports).toHaveLength(1)
  expect(raw).not.toContain('测试话语')
  await region.getByRole('button', { name: /轮次 1 .*语音接入/ }).click()
  await expect(page.locator('.vt-sentence')).toContainText('测试话语第1次')
  await expect(page.locator('.vt-detail')).toHaveAttribute('data-selected', 'input')
  await compare.click()
  await expect(rows).toHaveCount(1)
  await page.locator('.vt-page').getByRole('button', { name: '跟随最新' }).click()
  await expect(rows).toHaveCount(12)
  await expect(rows.first()).toHaveAttribute('aria-current', 'true')
  await expect(page.locator('.vt-sentence')).toContainText('测试话语第13次')
})

test('用草稿识别阈值预演澄清、转写冲突和等价查询，不保存或执行计划', async ({ page }) => {
  const { studio, state, button, node, agent } = await workspace(page)
  const before = await agent()
  await page.goto(studio)
  await node('input').click()
  await page.getByRole('spinbutton', { name: '最低识别置信度' }).fill('0.95')
  await button('订单变更').click()
  await page.getByRole('checkbox', { name: '模拟识别结果' }).check()
  const confidence = page.getByRole('spinbutton', { name: '模拟识别置信度' })
  await confidence.fill('1.1')
  await expect(button('运行预演')).toBeDisabled()
  await confidence.fill('0.94')
  await button('运行预演').click()
  const result = page.locator('.vs-result')
  await expect(result).toContainText('置信度低于阈值')
  await expect(result).toContainText('刚才没有听清')
  await expect(node('input')).toHaveAttribute('data-state', 'warn')
  await expect(node('business')).toHaveAttribute('data-state', 'skipped')
  await expect(page.locator('[data-link="context-merge"]')).toHaveAttribute('data-off', 'false')
  await capture(page, 'asr-clarify')
  await confidence.fill('0.95')
  await button('运行预演').click()
  await expect(result).toContainText('需审批')
  await expect(node('business')).toHaveAttribute('data-state', 'active')
  const alternative = page.getByRole('textbox', { name: '备选转写（可选）' })
  await alternative.fill('请取消订单 SC20260519')
  await button('运行预演').click()
  await expect(result).toContainText('备选转写冲突')
  await expect(result).not.toContainText('计划调用')
  await page.getByRole('textbox', { name: '预演话语' }).fill('查订单 SC20260519')
  await alternative.fill('请查订单 SC20260519')
  await button('运行预演').click()
  await expect(result).toContainText('备选转写为等价查询')
  await expect(result).toContainText('order.query')
  expect((await state()).sessions).toEqual([])
  expect((await state()).tasks).toEqual([])
  expect(await agent()).toEqual(before)
})

test('接话中途被新语音打断，看板实时保留先到的打断与后到的短句停止回执', async ({ page }) => {
  const provider = express().use(express.json())
  let requests = 0
  let closed = false
  provider.post('/v1/chat/completions', (_req, res) => {
    requests++
    res.once('close', () => {
      closed = true
    })
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let release!: () => void
  const delay = new Promise<void>((done) => {
    release = done
  })
  const trace = await page.context().newPage()
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('测试服务未启动')
    const { prefix, agent, api, state, planner } = await workspace(
      page,
      'http://127.0.0.1:' + address.port + '/v1',
    )
    expect(
      (
        await page.request.post(api + '/agents', {
          data: {
            ...(await agent()),
            modelId: planner,
            voiceOrchestration: { ...defaultOrchestration, delayMs: 0 },
          },
        })
      ).ok(),
    ).toBeTruthy()
    const { speak } = await speech(page)
    await page.route('**/sessions/*/playback', async (route) => {
      const data = route.request().postDataJSON()
      if (data.part === 'lead' && data.phase === 'interrupted') await delay
      await route.continue()
    })
    await page.goto(prefix + '/chat')
    await page.getByRole('button', { name: '以访客身份咨询' }).click()
    await page.getByRole('button', { name: '语音咨询' }).click()
    await expect(page.getByRole('button', { name: '静音', exact: true })).toBeVisible()
    await speak('我很着急，请问怎么办')
    const receipts = async () =>
      (await state()).events
        .filter((event) => event.type === 'voice.playback')
        .map((event) => [event.data.part, event.data.phase])
    await expect.poll(receipts).toEqual([['lead', 'playing']])
    await expect.poll(() => requests).toBe(1)
    const session = (await state()).sessions[0]
    const first = session.messages.find((m) => m.role === 'user')!
    await trace.goto(prefix + '/studio#trace/' + session.id + '?view=path&turn=' + first.id)
    const node = (name: string) => trace.locator('.vg-node[data-node=' + name + ']')
    await expect(node('planner')).toHaveAttribute('data-state', 'pending')
    await expect(node('reflex')).toHaveAttribute('data-state', 'active')
    await speak('停一下')
    await expect
      .poll(async () => (await state()).sessions[0].messages.find((m) => m.voiceLead)?.interrupted)
      .toBe(true)
    release()
    await expect.poll(receipts).toEqual([
      ['lead', 'playing'],
      ['lead', 'interrupted'],
    ])
    await expect(node('merge')).toHaveAttribute('data-state', 'stopped')
    await expect(node('output')).toContainText('接话播放未完成')
    await expect(node('planner')).toHaveAttribute('data-state', 'stopped')
    await expect.poll(() => closed).toBe(true)
    await expect(page.locator('body')).toHaveAttribute('data-spoken', '我明白您很着急。|')
    await capture(trace, 'interrupted')
    expect(requests).toBe(1)
  } finally {
    release()
    await trace.close()
    server.closeAllConnections()
    server.close()
  }
})

for (const outcome of ['按序播完', '被打断', '合成失败'] as const) {
  test('接话播放期间只提前合成一次已提交的回答 · ' + outcome, async ({ page }) => {
    const provider = express().use(express.json())
    const lead = '我明白您很着急。'
    const core = '请告诉我具体情况。'
    const requests: string[] = []
    let complete: (() => void) | undefined
    let cancelled = false
    provider.post('/v1/chat/completions', (_req, res) => {
      complete = () => {
        res.type('text/event-stream')
        res.write(
          'data: ' +
            JSON.stringify({ choices: [{ delta: { content: core }, finish_reason: 'stop' }] }) +
            '\n\n',
        )
        res.end('data: [DONE]\n\n')
      }
    })
    provider.post('/v1/audio/speech', (req, res) => {
      requests.push(req.body.input)
      if (req.body.input === core && outcome === '被打断') {
        res.once('close', () => {
          cancelled = !res.writableEnded
        })
        return
      }
      if (req.body.input === core && outcome === '合成失败') {
        res.status(502).json({ error: { message: '合成测试失败' } })
        return
      }
      res.type('audio/wav').send(Buffer.alloc(256))
    })
    const server = provider.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('测试服务未启动')
      const baseUrl = 'http://127.0.0.1:' + address.port + '/v1'
      const { prefix, state, api, agent, planner, errors, node } = await workspace(page, baseUrl)
      const tts = await page.request.post(api + '/models', {
        data: { kind: 'tts', provider: 'openai', name: '本地合成', model: 'speech', baseUrl, active: true },
      })
      expect(tts.status()).toBe(201)
      const configured = await page.request.post(api + '/agents', {
        data: {
          ...(await agent()),
          modelId: planner,
          voiceOrchestration: { ...defaultOrchestration, delayMs: 0 },
        },
      })
      expect(configured.ok()).toBeTruthy()
      const { speak } = await speech(page)
      await page.addInitScript((holdFirst) => {
        let count = 0
        Object.defineProperty(window, 'Audio', {
          value: class {
            onended?: () => void
            play() {
              document.body.dataset.audioCount = String(++count)
              window.addEventListener('audio-finish', () => this.onended?.(), { once: true })
              if (holdFirst && count === 1)
                return new Promise<void>((done) =>
                  window.addEventListener('allow-start', () => done(), { once: true }),
                )
              return Promise.resolve()
            }
            pause() {}
          },
        })
      }, outcome === '按序播完')
      const fire = (name: string) => page.evaluate((name) => window.dispatchEvent(new Event(name)), name)
      const reports = async () => (await state()).events.filter((e) => e.type === 'voice.playback')
      const phases = async () => (await reports()).map((e) => [e.data.part ?? 'reply', e.data.phase])
      await page.goto(prefix + '/chat')
      await page.getByRole('button', { name: '以访客身份咨询' }).click()
      await page.getByRole('button', { name: '语音咨询' }).click()
      await expect(page.getByRole('button', { name: '静音', exact: true })).toBeVisible()
      await speak('我很着急，请问怎么办')
      const body = page.locator('body')
      await expect(body).toHaveAttribute('data-audio-count', '1')
      await expect.poll(() => !!complete).toBe(true)
      if (outcome !== '按序播完') await expect.poll(phases).toEqual([['lead', 'playing']])
      complete!()
      await expect(page.locator('.guest-log [data-speaker=assistant]').last()).toContainText(core)
      if (outcome === '按序播完') {
        expect(requests).toEqual([lead])
        expect(await phases()).toEqual([])
        await fire('allow-start')
      }
      await expect.poll(() => requests.slice()).toEqual([lead, core])
      await expect.poll(phases).toEqual([['lead', 'playing']])
      await expect(body).toHaveAttribute('data-audio-count', '1')
      if (outcome === '被打断') {
        await page.getByRole('button', { name: '打断', exact: true }).click()
        await expect.poll(() => cancelled).toBe(true)
        await expect.poll(phases).toEqual([
          ['lead', 'playing'],
          ['lead', 'interrupted'],
        ])
        await fire('audio-finish')
        await expect(body).toHaveAttribute('data-audio-count', '1')
      } else {
        const synthesis = async () =>
          (await state()).events.filter((e) => e.type === 'tts.completed' || e.type === 'tts.failed')
        await expect.poll(async () => (await synthesis()).length).toBe(2)
        await fire('audio-finish')
        const ended = [
          ['lead', 'playing'],
          ['lead', 'ended'],
        ]
        if (outcome === '合成失败') {
          await expect.poll(phases).toEqual([...ended, ['reply', 'failed']])
          await expect(body).toHaveAttribute('data-audio-count', '1')
        } else {
          await expect.poll(phases).toEqual([...ended, ['reply', 'playing']])
          await expect(body).toHaveAttribute('data-audio-count', '2')
          await fire('audio-finish')
          await expect.poll(phases).toEqual([...ended, ['reply', 'playing'], ['reply', 'ended']])
        }
        expect((await reports()).at(-1)?.data.attemptId).toBe((await synthesis())[1].data.attemptId)
      }
      expect(requests).toEqual([lead, core])
      const session = (await state()).sessions[0]
      expect(session.messages.filter((m) => m.role === 'assistant').map((m) => m.text)).toEqual([lead + core])
      if (outcome === '按序播完') {
        await page.goto(prefix + '/studio#trace/' + session.id + '?view=path&step=output')
        await expect(node('output')).toContainText('浏览器报告播完')
        await expect(page.locator('.vt-detail')).toContainText('接话合成耗时')
        await expect(page.locator('.vt-detail')).toContainText('回答合成耗时')
        await expect(page.locator('.vt-timing')).toContainText('两段回执间隔')
      }
      expect(errors).toEqual([])
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
}
