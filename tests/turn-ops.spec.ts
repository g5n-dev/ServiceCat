import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { SimDevice } from '../sim'

test('从预取指标连续标注跨会话原话，试跑不会执行撤单或保存草稿', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  for (const text of ['查订单 SC20260518', '查订单 SC20260519']) {
    const { id } = await (await page.request.post(api + '/sessions', { data: { agentId: 'mia' } })).json()
    expect(
      (await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })).ok(),
    ).toBeTruthy()
  }
  await page.goto(prefix + '/studio#quality?tab=metrics')
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await click('Tvoice')
  await expect(page.locator('.tm-summary')).toContainText('首帧 P95')
  await expect(page.locator('.tm-scope')).toContainText('终端通话从话段结束到服务端发出首帧，不含终端播放')
  await click('预取与执行')
  await page.locator('.tm-summary button').filter({ hasText: '预取复用率' }).click()
  await expect(page.locator('.tm-item')).toHaveCount(2)
  await page.getByRole('button', { name: /连续标注.*2/ }).click()
  const prompt = page.locator('#ta-prompt')
  await expect(prompt).toHaveValue('查订单 SC20260519')
  await click('试跑当前规则')
  const debug = page.getByLabel('调试输入')
  await debug.fill('取消订单 SC20260518')
  await debug.press('Control+Enter')
  await expect(page.locator('.td-trial')).toContainText('意图顺序有变化')
  await expect(prompt).toHaveValue('查订单 SC20260519')
  expect((await (await page.request.get(api + '/training')).json()).rows).toHaveLength(0)
  expect((await (await page.request.get(api + '/state')).json()).tasks).toHaveLength(2)
  await click('采用原回复')
  await click('保存并下一轮')
  await expect(prompt).toHaveValue('查订单 SC20260518')
  await expect(page.locator('.ta-batch')).toContainText('1 / 2')
  await click('采用原回复')
  await click('保存标注')
  await expect(page.locator('.ta-batch')).toContainText('本批完成')
  await page.goBack()
  await expect(page.locator('.tm-chip')).toContainText('预取复用率')
})
test('选择终端后确认才下发外呼，切换终端时不沿用号码，接听挂断绑定通话', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const base = prefix + '/api/sim'
  const devices: SimDevice[] = ['east', 'west'].map((id) => ({
    id,
    agentId: 'mia',
    engine: 'cascade',
    provider: 'openai',
    ready: true,
    status: 'idle',
    rxBytes: 0,
    txBytes: 0,
    canDial: true,
  }))
  const controls: unknown[] = []
  await page.route('**' + base + '**', async (route) => {
    const r = route.request()
    if (r.method() === 'GET') return route.fulfill({ json: { devices, ready: true } })
    const target = new URL(r.url()).pathname.split('/').pop()!
    const action = r.postDataJSON()
    controls.push([target, action])
    const d = devices.find((d) => d.id === target)!
    d.status = action.action === 'dial' ? 'dialing' : action.action === 'answer' ? 'connected' : 'idle'
    d.callId = d.id + '-call'
    return route.fulfill({ json: d })
  })
  await page.setViewportSize({ width: 360, height: 780 })
  await page.goto(prefix + '/studio#voice?tab=devices')
  const station = page.locator('.sd-station')
  const choose = (id: string) => page.locator('.sd-columns aside button').filter({ hasText: id }).click()
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const tel = page.getByLabel('被叫号码')
  await tel.fill('+15550100123')
  await choose('west')
  await expect(tel).toHaveValue('')
  await tel.fill('+15550100124')
  await click('拨号')
  await expect(page.getByRole('dialog')).toContainText('west')
  expect(controls).toEqual([])
  await click('确认拨号')
  await expect(station).toContainText('拨号中')
  await click('挂断')
  await expect(station).toContainText('空闲')
  devices[0].status = 'ringing'
  devices[0].callId = 'east-call'
  await click('刷新')
  await choose('east')
  await click('接听')
  await expect(station).toContainText('通话中')
  expect(controls).toEqual([
    ['west', { action: 'dial', number: '+15550100124' }],
    ['west', { action: 'hangup', callId: 'west-call' }],
    ['east', { action: 'answer', callId: 'east-call' }],
  ])
  expect(
    await page.locator('.sd-page').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1)
})

test('轮次详情展开工具与预取，注入沙盒订单后继续对话并返回原轮次', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const { id } = await (await page.request.post(api + '/sessions', { data: { agentId: 'mia' } })).json()
  for (let i = 0; i < 2; i++) {
    const draft = await page.request.post(api + '/sessions/' + id + '/partial', {
      data: { text: '查订单 SC20260519' },
    })
    expect(draft.ok()).toBeTruthy()
    expect((await draft.json()).intent.preloads.calls.at(-1)).toMatchObject({
      replyCandidate: true,
      outcome: 'prepared',
    })
  }
  for (const text of ['查订单 SC20260519', '第二轮营业时间'])
    expect(
      (await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })).ok(),
    ).toBeTruthy()
  await page.goto(prefix + '/studio#quality?tab=metrics')
  await page.locator('.tm-item').filter({ hasText: '查订单' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('.tt-reads [data-state=reused] b')).toContainText('预生成答复已复用')
  await expect(dialog.locator('.tt-reads [data-state=discarded] b')).toContainText('预生成答复已丢弃')
  await expect(dialog.locator('.tt-reads')).toContainText('沿用预取 v1')
  await dialog.locator('.tt-row').click()
  await expect(dialog.locator('.tt-data')).toContainText('SC20260519')
  await expect(dialog.locator('.tt-data')).toContainText('已发货')
  await dialog.getByRole('button', { name: '分支调试' }).click()
  await dialog.getByLabel('注入上下文（选填）').fill('当前讨论的订单 SC20260519')
  await dialog.getByLabel('覆盖沙盒订单').check()
  await dialog.getByLabel('调试订单状态').selectOption('未发货')
  await dialog.getByRole('button', { name: '创建分支并继续' }).click()
  const transcript = page.locator('.transcript')
  await expect(transcript).toContainText('当前讨论的订单')
  await expect(transcript).not.toContainText('第二轮营业时间')
  await page.locator('.composer textarea').fill('查订单 SC20260519')
  await page.locator('.composer textarea').press('Enter')
  await expect(transcript).toContainText('未发货')
  await page.getByRole('button', { name: /沙盒 · 原轮次/ }).click()
  await expect(dialog.locator('.tm-copy')).toContainText('查订单 SC20260519')
})

test('个人大盘按原样本下钻，进入详情再返回仍保留样本范围', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const { id } = await (await page.request.post(api + '/sessions', { data: { agentId: 'mia' } })).json()
  for (const text of ['查订单 SC20260519', '取消订单 SC20260518']) {
    expect(
      (await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })).ok(),
    ).toBeTruthy()
  }
  expect(
    (
      await page.request.put(api + '/auth/dashboard', {
        data: { version: 0, metrics: ['tvoice', 'reuse'], range: 'day' },
      })
    ).ok(),
  ).toBeTruthy()
  await page.goto(prefix + '/studio#overview')
  await expect(page.locator('[data-metric=tvoice]')).toContainText('—')
  const reuse = page.locator('[data-metric=reuse]')
  await expect(reuse).toContainText('100.0%')
  await reuse.click()
  await expect(page.locator('.tm-chip').filter({ hasText: '大盘样本' })).toContainText('1')
  await expect(page.locator('.tm-item')).toHaveCount(1)
  await page.locator('.tm-item').click()
  await expect(page.getByRole('dialog')).toContainText('SC20260519')
  await page.goBack()
  await page.locator('.tm-chip').filter({ hasText: '预取复用率' }).click()
  await expect(page.locator('.tm-item')).toHaveCount(1)
  await page.locator('.tm-chip').filter({ hasText: '大盘样本' }).click()
  await expect(page.locator('.tm-item')).toHaveCount(2)
})
