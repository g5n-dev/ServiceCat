import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { SimDevice } from '../sim'
import { newWorkspace } from './commitFixture'

function gateway(id: string, overrides: Partial<SimDevice> = {}): SimDevice {
  return {
    id,
    agentId: 'mia',
    engine: 'cascade',
    provider: 'openai',
    ready: true,
    status: 'idle',
    canDial: true,
    rxBytes: 0,
    txBytes: 0,
    ...overrides,
  }
}

async function openFleet(page: Page, devices: SimDevice[], width: number) {
  const { prefix } = await newWorkspace(page)
  const base = prefix + '/api/sim'
  const commands: [string, unknown][] = []
  // Intercept the whole SIM API, including a request sent to a wrong tenant.
  // No device command may reach even the disposable test server.
  await page.route(/\/api\/sim(?:[/?]|$)/, async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === base && request.method() === 'GET') return route.fulfill({ json: { devices, ready: true } })
    const device = devices.find((d) => path === base + '/' + d.id)
    if (!device || request.method() !== 'POST') {
      commands.push([path, 'unexpected request'])
      return route.fulfill({ status: 400, json: { error: 'Unexpected SIM command' } })
    }
    const body = request.postDataJSON()
    commands.push([device.id, body])
    if (body.action === 'configure') {
      const engine = body.greetingCandidate ? 'parallel' : body.primary
      if (!device.allowedEngines?.includes(engine))
        return route.fulfill({ status: 403, json: { error: '设备未授权此语音路径' } })
      device.engine = engine
      device.arbitrationMs = body.arbitrationMs
    } else if (body.action === 'dial') {
      device.status = 'dialing'
      device.callId = randomUUID()
    } else if (body.action === 'answer') device.status = 'connected'
    else if (body.action === 'hangup') device.status = 'ending'
    return route.fulfill({ json: device })
  })
  await page.setViewportSize({ width, height: 780 })
  await page.goto(prefix + '/studio#voice?tab=devices')
  const root = page.locator('.sd-page')
  const station = root.locator('.sd-station')
  await expect(station.locator('.sd-heading h2')).toHaveText(devices[0].id)
  return {
    station,
    commands,
    select: async (id: string) => {
      await root.locator('.sd-columns aside button').filter({ hasText: id }).click()
      await expect(station.locator('.sd-heading h2')).toHaveText(id)
    },
    button: (name: string) => root.getByRole('button', { name, exact: true }),
    checkWidth: async () => {
      for (const region of [root, station]) {
        expect(await region.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      }
    },
  }
}

test('终端流控按设备刷新窗口、积压、丢帧和停播回执，兼容旧协议', async ({ page }) => {
  const active = gateway('adaptive', {
    status: 'connected',
    callId: randomUUID(),
    initialBytes: 3072,
    computeWindows: [5, 10, 15],
    rxBytes: 2097152,
    txBytes: 65536,
    flow: {
      windowBytes: 8192,
      targetBytes: 8192,
      pendingBytes: 6144,
      peakBytes: 6144,
      adjustments: 0,
      droppedFrames: 0,
      stops: 0,
      waitMs: 0,
    },
  })
  const legacy = gateway('legacy', { status: 'connected', callId: randomUUID() })
  const { station, commands, checkWidth, select, button } = await openFleet(page, [active, legacy], 320)
  await expect(station).toContainText('合成目标字数 5 → 10 → 15')
  await expect(station).toContainText('流控起始窗口 3.0 KiB')
  const progress = station.getByRole('progressbar', { name: '下行在途' })
  const flow = station.locator('.sd-flow')
  const metric = (label: string) => flow.locator('.sd-flow-meta span').filter({ hasText: label }).locator('b')
  await expect(station.locator('.sd-traffic b')).toHaveText(['2.00 MiB', '64.0 KiB'])
  const target = flow.locator('.sd-meter i')
  await expect(target).toHaveAttribute('title', '下行目标 · 8.0 KiB')
  await expect(progress).toHaveAttribute('max', '8192')
  await expect(progress).toHaveAttribute('value', '6144')
  await expect(flow).toContainText('6.0 KiB / 8.0 KiB')
  await expect(metric('满窗回执')).toHaveText('—')
  await expect(metric('终端停播')).toHaveText('—')
  await expect(metric('上行目标')).toHaveText('—')
  active.flow = {
    ...active.flow!,
    pendingBytes: 0,
    peakBytes: 8192,
    targetBytes: 4096,
    uploadTarget: 6,
    ackMs: 245,
    adjustments: 2,
    droppedFrames: 3,
    stops: 1,
    stopMs: 14,
  }
  await button('刷新').click()
  await expect(progress).toHaveAttribute('value', '0')
  await expect(target).toHaveAttribute('title', '下行目标 · 4.0 KiB')
  await expect.poll(() => target.evaluate((el) => el.style.left)).toBe('50%')
  await expect(metric('下行目标')).toHaveText('4.0 KiB')
  await expect(metric('上行目标')).toHaveText('6')
  await expect(metric('满窗回执')).toHaveText('245 ms')
  await expect(metric('本段调窗')).toHaveText('2')
  await expect(metric('单段积压峰值')).toHaveText('8.0 KiB')
  await expect(metric('丢弃帧')).toHaveText('3')
  await expect(metric('打断次数')).toHaveText('1')
  await expect(metric('终端停播')).toHaveText('14 ms')
  await checkWidth()
  await select(legacy.id)
  await expect(flow).toContainText('旧协议，未启用终端流控')
  await expect(progress).toHaveCount(0)
  await expect(flow.locator('.sd-flow-meta')).toHaveCount(0)
  await select(active.id)
  await expect(metric('终端停播')).toHaveText('14 ms')
  active.status = 'idle'
  delete active.flow
  delete active.callId
  await button('刷新').click()
  await expect(flow).toHaveCount(0)
  expect(commands).toEqual([])
})

test('窄屏外呼仅向确认的级联终端提交本次背景和策略，号码与草稿不跨设备', async ({ page }) => {
  const east = gateway('gateway-east')
  const west = gateway('gateway-west')
  const { station, commands, checkWidth, select, button } = await openFleet(page, [east, west], 360)
  const brief = station.locator('.sd-brief')
  const open = () => brief.locator(':scope > summary').click()
  const number = station.getByLabel('被叫号码')
  await open()
  await brief.getByLabel('内部备注').fill('仅东区')
  await brief.getByLabel('所有工具均需审批').check()
  await number.fill('+12025550110')
  await select(west.id)
  await expect(number).toBeEmpty()
  await expect(brief).not.toContainText('已设置')
  await open()
  await expect(brief.getByLabel('内部备注')).toBeEmpty()
  await expect(brief.getByLabel('所有工具均需审批')).not.toBeChecked()
  await number.fill('+12025550111')
  await brief.getByLabel('开场订单号').fill('_bad')
  await expect(brief.getByRole('alert')).toContainText('3–37')
  await expect(button('拨号')).toBeDisabled()
  await brief.getByLabel('开场订单号').fill('SC20260519')
  await brief.getByLabel('内部备注').fill('  西区回访  ')
  await brief.locator('.sb-fields summary').click()
  await brief.getByLabel(/order\.query/).check()
  await brief.getByLabel('最低置信度').fill('0.88')
  await brief.getByLabel('禁用会话预取').check()
  await checkWidth()
  await button('拨号').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('gateway-west')
  await expect(dialog).toContainText('+12025550111')
  await expect(dialog).toContainText('使用 SIM 网关时请核对运营商资费')
  expect(commands).toEqual([])
  await dialog.getByRole('button', { name: '确认拨号' }).click()
  await expect(station.locator('.sd-heading')).toContainText('拨号中')
  await expect(brief).toHaveCount(0)
  expect(commands).toEqual([
    [
      west.id,
      {
        action: 'dial',
        number: '+12025550111',
        brief: {
          orderId: 'SC20260519',
          note: '西区回访',
          intents: ['order.query'],
          minConfidence: 0.88,
          disablePrefetch: true,
        },
      },
    ],
  ])
})

test('来电换线后清空上次草稿，仅接听携带背景，端到端终端不显示级联设置', async ({ page }) => {
  const incoming = gateway('inbound', { status: 'ringing', callId: randomUUID(), canDial: false })
  const realtime = gateway('qwen', { engine: 'realtime', provider: 'dashscope' })
  const { station, commands, select, button } = await openFleet(page, [incoming, realtime], 390)
  const brief = station.locator('.sd-brief')
  await brief.locator(':scope > summary').click()
  await brief.getByLabel('内部备注').fill('旧来电')
  incoming.callId = randomUUID()
  await button('刷新').click()
  await expect(brief.locator(':scope > summary')).not.toContainText('已设置')
  await brief.locator(':scope > summary').click()
  await expect(brief.getByLabel('内部备注')).toBeEmpty()
  await brief.getByLabel('所有工具均需审批').check()
  await button('接听').click()
  await expect(station.locator('.sd-heading')).toContainText('通话中')
  await button('挂断').click()
  await expect(station.locator('.sd-heading')).toContainText('挂断中')
  await select(realtime.id)
  await expect(station).toContainText('Qwen Omni Realtime')
  await expect(brief).toHaveCount(0)
  expect(commands).toEqual([
    [incoming.id, { action: 'answer', callId: incoming.callId, brief: { reviewAll: true } }],
    [incoming.id, { action: 'hangup', callId: incoming.callId }],
  ])
})

test('转写分流仅在授权实时模式显示，预览路径不能调整部署授权', async ({ page }) => {
  const routed = gateway('routed', {
    engine: 'realtime',
    realtimeRouting: 'intent',
    provider: 'dashscope',
    historyLimit: 6,
    ready: false,
    computeWindows: [5, 10, 20],
  })
  const direct = gateway('direct', { engine: 'realtime' })
  const guided = gateway('guided', { engine: 'realtime', realtimeRouting: 'guided' })
  const switchable = gateway('switchable', {
    engine: 'cascade',
    realtimeRouting: 'intent',
    allowedEngines: ['cascade', 'realtime', 'parallel'],
    historyLimit: 3,
    greetings: [],
  })
  const { station, commands, select, checkWidth, button } = await openFleet(
    page,
    [routed, direct, switchable, guided],
    360,
  )
  await expect(station).toContainText('实时转写分流')
  await expect(station).toContainText('实时模型历史消息上限 0')
  await expect(station).toContainText('等待转写终稿')
  await expect(station).toContainText('转写分流还需启用工作区语音合成')
  await expect(station).toContainText('合成目标字数 5 → 10 → 20')
  await expect(station).not.toContainText('ASR →')
  await expect(station.locator('.sd-brief')).toHaveCount(0)
  await station.getByLabel('被叫号码').fill('+12025550111')
  await expect(button('拨号')).toBeDisabled()
  await checkWidth()
  await select(direct.id)
  await expect(station).toContainText('实时模型历史消息上限 6')
  await expect(station).toContainText('不触发工作区预取或工具')
  await expect(station).not.toContainText('实时转写分流')
  await select(guided.id)
  await expect(station).toContainText('实时模型历史消息上限 0')
  await expect(station).toContainText('终稿核实后才播报')
  await expect(station).toContainText('只读结果注入')
  await expect(station).toContainText('向模型发送本地知识或订单状态')
  await expect(station).not.toContainText('不触发工作区预取或工具')
  await checkWidth()
  await select(switchable.id)
  await expect(station).not.toContainText('实时模型历史消息上限')
  await expect(station).not.toContainText('实时转写分流')
  await station.locator('.sd-engine summary').click()
  await station.locator('.sd-engine select').selectOption('realtime')
  await expect(station).toContainText('实时模型历史消息上限 3')
  await expect(station).toContainText('问候清单为空')
  await expect(station).not.toContainText('不触发工作区预取或工具')
  await expect(station.getByRole('switch')).toHaveCount(0)
  await station.locator('.sd-engine select').selectOption('cascade')
  await station.getByRole('switch', { name: '实时问候候选' }).check()
  await expect(station).toContainText('问候清单为空。不会请求问候候选')
  await expect(station).not.toContainText('实时模型只提供转写终稿')
  await checkWidth()
  await select(routed.id)
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await expect(station).toContainText('Transcript routing')
  await expect(station).toContainText('only approved greetings')
  await checkWidth()
  await select(guided.id)
  await expect(station).toContainText('Read-only context')
  await expect(station).toContainText('Real-time model history limit 0')
  await expect(station).toContainText('local knowledge or order status')
  await checkWidth()
  expect(commands).toEqual([])
})

test('问候仲裁与独立转写复核分开显示，部署配置不可在界面改写', async ({ page }) => {
  const observed = gateway('observed', {
    engine: 'parallel',
    observerProvider: 'dashscope',
    allowedEngines: ['parallel', 'cascade'],
  })
  const plain = gateway('plain')
  const { station, commands, select, checkWidth } = await openFleet(page, [observed, plain], 360)
  const root = page.locator('.sd-page')
  await expect(root.locator('.page-head')).toContainText('使用浏览器麦克风请前往「实时语音」')
  await expect(root.locator('.sd-path b')).toHaveText(['ServiceCat', '已绑定终端', '终端通话'])
  await expect(root.locator('.sd-setup summary')).toHaveText('接入示例 · Linux SIM 网关')
  await expect(station.locator('.sd-pipeline strong')).toHaveText('主引擎 · 级联')
  await expect(station).toContainText('分段结束即可向实时模型发送整段音频')
  await expect(station).toContainText('非问候或未采用也可能计费')
  await expect(station).toContainText('同一授权问候')
  await expect(station).toContainText('独立转写复核 · DashScope')
  await expect(station).toContainText('额外发送音频，仅比对转写，不参与回复或打断')
  await station.locator('.sd-engine summary').click()
  await expect(station.locator('.sd-engine select')).toHaveCount(1)
  await expect(station.locator('.sd-engine option')).toHaveText(['级联'])
  await expect(station.getByRole('combobox', { name: '主引擎' })).toBeDisabled()
  await expect(station.getByRole('switch', { name: '实时问候候选' })).toBeChecked()
  await expect(station.getByRole('switch')).toHaveCount(1)
  await checkWidth()
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await expect(root.locator('h1')).toHaveText('Voice endpoints')
  await expect(root.locator('.sd-path b')).toHaveText(['ServiceCat', 'Registered endpoints', 'Endpoint call'])
  await expect(root.locator('.sd-setup summary')).toHaveText('Setup example · Linux SIM gateway')
  await expect(station.locator('.sd-pipeline strong')).toHaveText('Primary engine · Cascade')
  await expect(station.getByRole('switch', { name: 'Real-time greeting candidate' })).toBeChecked()
  await expect(station).toContainText('Independent transcript cross-check · DashScope')
  await expect(station).toContainText('the same approved greeting')
  await expect(station).toContainText('It cannot reply or interrupt.')
  await expect(station).toContainText('discarded candidates may incur charges')
  await checkWidth()
  await select(plain.id)
  await expect(station).not.toContainText('Independent transcript cross-check')
  expect(commands).toEqual([])
})

test('主引擎与问候候选按授权组合提交，隐藏的仲裁草稿不会跨主引擎生效', async ({ page }) => {
  const d = gateway('both', {
    allowedEngines: ['cascade', 'parallel', 'realtime'],
    observerProvider: 'openai',
    arbitrationMs: 175,
  })
  const { station, commands, button, checkWidth } = await openFleet(page, [d], 320)
  const edit = () => station.locator('.sd-engine summary').click()
  const primary = station.getByRole('combobox', { name: '主引擎' })
  const candidate = station.getByRole('switch', { name: '实时问候候选' })
  const wait = station.getByRole('spinbutton', { name: '仲裁等待' })
  const apply = button('应用到此终端')
  await edit()
  await expect(primary.locator('option')).toHaveText(['级联', '端到端'])
  await expect(candidate).not.toBeChecked()
  await expect(apply).toBeDisabled()
  await candidate.check()
  await expect(station.locator('.sd-engine')).toContainText('非问候或未采用也可能计费')
  await expect(wait).toHaveValue('175')
  await wait.fill('2001')
  await expect(apply).toBeDisabled()
  await wait.fill('0')
  await checkWidth()
  await apply.click()
  await expect(station.locator('.sd-route-note')).toHaveCount(2)
  await expect(station.locator('.sd-pipeline strong')).toHaveText('主引擎 · 级联')
  await expect(station.locator('.sd-brief')).toHaveCount(0)
  await edit()
  await wait.fill('56')
  await primary.selectOption('realtime')
  await expect(candidate).toHaveCount(0)
  await expect(wait).toHaveCount(0)
  await apply.click()
  await expect(station.locator('.sd-pipeline strong')).toHaveText('主引擎 · 端到端')
  await expect(station).toContainText('独立转写复核 · OpenAI')
  await edit()
  await primary.selectOption('cascade')
  await expect(candidate).not.toBeChecked()
  await apply.click()
  await expect(station.locator('.sd-brief')).toHaveCount(1)
  expect(commands).toEqual([
    [d.id, { action: 'configure', primary: 'cascade', greetingCandidate: true, arbitrationMs: 0 }],
    [d.id, { action: 'configure', primary: 'realtime', greetingCandidate: false, arbitrationMs: 0 }],
    [d.id, { action: 'configure', primary: 'cascade', greetingCandidate: false, arbitrationMs: 0 }],
  ])
})

test('仅授权候选级联时锁定开关，切换主引擎不会越权启用裸级联或候选', async ({ page }) => {
  const only = gateway('only', { engine: 'parallel', allowedEngines: ['parallel'] })
  const restricted = gateway('restricted', { engine: 'realtime', allowedEngines: ['realtime', 'parallel'] })
  const plain = gateway('plain', { engine: 'realtime', allowedEngines: ['realtime', 'cascade'] })
  const { station, commands, button, checkWidth, select } = await openFleet(
    page,
    [only, restricted, plain],
    360,
  )
  const edit = () => station.locator('.sd-engine summary').click()
  const candidate = station.getByRole('switch', { name: '实时问候候选' })
  const primary = station.getByRole('combobox', { name: '主引擎' })
  const apply = button('应用到此终端')
  await edit()
  await expect(primary).toBeDisabled()
  await expect(candidate).toBeDisabled()
  await expect(candidate).toBeChecked()
  await expect(station).toContainText('部署仅允许开启问候候选的级联')
  await station.getByRole('spinbutton', { name: '仲裁等待' }).fill('120')
  await apply.click()
  await expect(station).toContainText('仲裁等待 120 ms')
  await select(restricted.id)
  await edit()
  await primary.selectOption('cascade')
  await expect(candidate).toBeDisabled()
  await expect(candidate).toBeChecked()
  await expect(station).toContainText('非问候或未采用也可能计费')
  await checkWidth()
  await apply.click()
  await expect(station.locator('.sd-pipeline strong')).toHaveText('主引擎 · 级联')
  await select(plain.id)
  await edit()
  await primary.selectOption('cascade')
  await expect(candidate).toBeDisabled()
  await expect(candidate).not.toBeChecked()
  await expect(station).toContainText('此终端未授权问候候选')
  await apply.click()
  await expect(station.locator('.sd-brief')).toHaveCount(1)
  expect(commands).toEqual([
    [only.id, { action: 'configure', primary: 'cascade', greetingCandidate: true, arbitrationMs: 120 }],
    [restricted.id, { action: 'configure', primary: 'cascade', greetingCandidate: true, arbitrationMs: 350 }],
    [plain.id, { action: 'configure', primary: 'cascade', greetingCandidate: false, arbitrationMs: 350 }],
  ])
})
