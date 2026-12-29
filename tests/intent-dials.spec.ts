import { expect, test, type Locator, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { Flow, State } from '../shared'

const action = (item: Locator, name: string) => item.getByRole('button', { name, exact: true })
const wheel = (item: Locator, kind: string) => item.locator('.ig-wheel[data-kind="' + kind + '"]')
async function fixture(page: Page, planned = false) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  async function post(path: string, data: unknown) {
    const result = await page.request.post(api + path, { data })
    expect(result.ok(), path + ' ' + result.status()).toBeTruthy()
    return result.json()
  }
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const flow: Flow = {
    id: 'order-track',
    name: '核实并查单',
    enabled: true,
    nodes: [
      { id: 'start', type: 'trigger', x: 0, y: 0, label: '开始识别', value: '*' },
      { id: 'verify', type: 'condition', x: 260, y: 0, label: '核对订单', value: 'orderId=SC20260519' },
      { id: 'tool', type: 'capability', x: 520, y: 0, label: '调用查询', value: '' },
      { id: 'answer', type: 'reply', x: 780, y: 0, label: '反馈查询结果', value: '{{result}}' },
    ],
    edges: [
      { id: 'check', source: 'start', target: 'verify' },
      { id: 'accepted', source: 'verify', target: 'tool', branch: 'yes' },
      { id: 'fallback', source: 'verify', target: 'tool', branch: 'no' },
      { id: 'feedback', source: 'tool', target: 'answer' },
    ],
  }
  if (planned) {
    const agent = (await state()).agents.find((a) => a.id === 'mia')!
    await post('/flows', flow)
    await post('/agents', { ...agent, id: 'clerk', name: '订单助手', flowId: flow.id })
  }
  const { id } = await post('/sessions', {
    name: '林女士',
    agentId: planned ? 'clerk' : 'mia',
    channel: 'chat',
  })
  const session = '/sessions/' + id
  const say = (text: string, partial = false) =>
    post(session + (partial ? '/partial' : '/messages'), { text })
  const url = prefix + '/studio#sessions/' + id
  const panel = page.locator('.inspector .intent')
  const dialog = page.locator('.dr-dialog')
  return { post, state, flow, say, url, panel, dialog, id }
}

test('每次换意图只换一次标题，锁定后齿轮逐步带动流程，保留当时的条件、分支和节点名', async ({ page }) => {
  const { url, panel, dialog, flow, state, post, say } = await fixture(page, true)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => {
    document.addEventListener('animationstart', (event) => {
      const el = event.target
      if (!(el instanceof Element) || !el.closest('.inspector .intent')) return
      if (
        event.animationName === 'ig-drive' ||
        (event.animationName === 'ig-arrive' && el.closest('.ig-name'))
      )
        document.documentElement.dataset.dials =
          (document.documentElement.dataset.dials || '') + event.animationName + ' '
    })
  })
  await page.goto(url)
  const draft = page.locator('.composer textarea')
  const inspector = panel.locator('.ig-inspector')
  const gear = inspector.locator('.ig-gear')
  const track = wheel(panel, 'flow'),
    slots = wheel(panel, 'slots')
  await draft.fill('查订单 SC20260518')
  await expect(panel.locator('.ig-title')).toContainText('订单查询')
  await expect(gear).toHaveAccessibleName('意图预判')
  await draft.fill('查物流 SC20260519')
  await expect(inspector).toHaveAttribute('data-transition', 'shift')
  await expect(panel.locator('.ig-title')).toContainText('物流查询')
  await expect(slots).toContainText('已更正')
  await expect(slots.locator('s')).toHaveText('SC20260518')
  expect((await state()).tasks).toHaveLength(0)
  await draft.press('Enter')
  await expect(gear).toHaveAccessibleName('意图已锁定')
  await expect(track).toHaveAttribute('data-playing', 'true')
  await action(track, '暂停').click()
  await expect(track).not.toHaveAttribute('data-playing', 'true')
  await track.locator('.ig-window').press('Home')
  await expect(track).toContainText('开始识别')
  await action(track, '下一流程节点').click()
  await expect(track).toHaveAttribute('data-node', 'verify')
  await expect(track).toContainText('订单号 · 是')
  await track.locator('.ig-window').press('ArrowDown')
  await expect(track).toContainText('调用查询')
  await action(track, '回到最新').click()
  await expect(track).toContainText('任务完成')
  await expect(gear).toHaveAccessibleName('意图已锁定')
  const animations = await page.locator('html').getAttribute('data-dials')
  expect(animations!.split('ig-drive').length).toBeGreaterThan(2)
  expect(animations!.split('ig-arrive')).toHaveLength(2)
  await say('查订单 SC20260518')
  await expect(panel.locator('.ig-title')).toContainText('订单查询')
  await track.locator('.ig-window').press('Home')
  await action(track, '下一流程节点').click()
  await expect(track).toContainText('订单号 · 否')
  const before = await state()
  expect(before.events.filter((e) => e.type === 'policy.evaluated').map((e) => e.data.testedSlots)).toEqual([
    [{ nodeId: 'verify', field: 'orderId' }],
    [{ nodeId: 'verify', field: 'orderId' }],
  ])
  flow.name = '更新后的流程'
  flow.nodes[1].label = '后来改过的节点'
  await post('/flows', flow)
  await page.reload()
  await expect(track).not.toHaveAttribute('data-playing', 'true')
  await panel.locator('.is-replay').click()
  await dialog.locator('.dr-filters').getByText('流程节点').click()
  const playback = wheel(dialog, 'flow')
  await expect(playback).toContainText('核实并查单')
  await expect(playback).not.toContainText('更新后的流程')
  await expect(playback).toContainText('开始识别')
  await action(playback, '下一流程节点').click()
  await expect(playback).toContainText('核对订单')
  await action(dialog, '在回放中查找').click()
  const find = dialog.getByRole('searchbox')
  await find.fill('后来改过的节点')
  await expect(dialog.locator('.dr-find output')).toHaveText('无匹配')
  await find.fill('核对订单')
  await expect(dialog.locator('.dr-find output')).toHaveText('1 / 2')
  await find.press('Escape')
  await expect(dialog.locator('.dr-decision strong')).toHaveCSS('animation-name', 'none')
  await expect(playback).toContainText('订单号 · 是')
  const replaySlots = wheel(dialog, 'slots')
  await expect(replaySlots).toContainText('SC20260519')
  await expect(replaySlots.locator('s')).toHaveText('SC20260518')
  await expect(replaySlots).toHaveAttribute('data-tested', 'orderId')
  const position = await dialog.locator('.dr-player output').textContent()
  await action(replaySlots, '上一槽位记录').click()
  await expect(replaySlots).not.toHaveAttribute('data-tested', 'orderId')
  await expect(replaySlots.locator('.ig-paper b')).toHaveText('SC20260518')
  await expect(replaySlots).not.toContainText('当前条件')
  await expect(dialog.locator('.dr-player output')).toHaveText(position!)
  await action(replaySlots, '回到当前条件').click()
  await expect(replaySlots).toHaveAttribute('data-tested', 'orderId')
  await expect(replaySlots).toContainText('已更正')
  await expect(dialog.locator('.dr-index [aria-current]')).toContainText('核对订单')
  await action(dialog, '分析本轮').click()
  const facts = dialog.locator('.dr-facts')
  await expect(facts).toContainText('预判变化订单查询 → 物流查询')
  await expect(facts).toContainText('已更正订单号 · SC20260518 → SC20260519')
  await expect(facts).toContainText('条件分支核对订单 · 订单号 · 是')
  await expect(facts).not.toContainText('订单号 · 否')
  await facts.locator('button').filter({ hasText: '条件分支' }).click()
  await expect(facts).toHaveCount(0)
  await expect(dialog).not.toContainText('后来改过的节点')
  await playback.locator('.ig-window').press('End')
  await expect(playback).toContainText('任务完成')
  await expect(dialog.locator('.dr-filters button[aria-pressed]').first()).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  expect((await state()).tasks).toEqual(before.tasks)
})

for (const [order, status, outcome] of [
  ['SC20260518', 'completed', '任务完成'],
  ['SC20260519', 'failed', '执行失败'],
])
  test('同一意图依次补订单号和地址，滑动与审批均保留标题，回放显式更新至' + outcome, async ({ page }) => {
    const { url, panel, dialog, post, state, say } = await fixture(page)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await say('我想修改收货地址')
    await page.goto(url)
    const title = panel.locator('.ig-title')
    const track = wheel(panel, 'flow'),
      slots = wheel(panel, 'slots')
    await expect(slots).toContainText('订单号待补充')
    const first = await title.locator('b').textContent()
    await say(order)
    await expect(slots).toContainText('地址待补充')
    await expect(title.locator('b')).toHaveText(first!)
    await say('改到杭州市西湖区文三路 88 号')
    await expect(slots).toContainText('杭州市西湖区文三路')
    await expect(slots).toContainText('已补齐')
    await expect(track).toContainText('等待审批')
    await expect(panel.locator('.ig-inspector')).toHaveAttribute('data-transition', 'hold')
    await expect(title.locator('b')).toHaveText(first!)
    const area = slots.locator('.ig-window')
    const box = (await area.boundingBox())!
    await page.mouse.move(box.x + 12, box.y + 25)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width - 12, box.y + 25, { steps: 6 })
    await page.mouse.up()
    await expect(slots).toContainText('地址待补充')
    await area.press('ArrowUp')
    await expect(slots).toContainText(order)
    await expect(slots).toContainText('已补齐')
    await action(slots, '回到最新').click()
    await expect(slots).toContainText('文三路')
    const [task] = (await state()).tasks
    expect(task.status).toBe('waiting_approval')
    await panel.locator('.is-replay').click()
    await dialog.locator('.dr-filters').getByText('工具与审批').click()
    const steps = dialog.locator('.dr-index button')
    await expect(steps).toHaveCount(1)
    await expect(steps).toContainText('等待审批')
    await post('/tasks/' + task.id + '/approve', {})
    await expect.poll(async () => (await state()).tasks[0].status).toBe(status)
    await expect(action(dialog, '更新记录')).toBeVisible()
    await expect(steps).toHaveCount(1)
    await action(dialog, '更新记录').click()
    await expect(steps.last()).toContainText(outcome)
    await expect(steps.first()).toHaveAttribute('aria-current', 'step')
    await action(dialog, '分析本轮').click()
    const reviewed = dialog.locator('.dr-facts button')
    await expect(reviewed.filter({ hasText: '审批通过' })).toContainText('审批等待')
    await expect(reviewed.filter({ hasText: outcome })).toHaveCount(1)
    await reviewed.filter({ hasText: outcome }).click()
    await expect(steps.last()).toHaveAttribute('aria-current', 'step')
    await expect(dialog.locator('.dr-heading')).toContainText(outcome)
    await page.keyboard.press('Escape')
    await expect(track).toContainText(outcome)
    await expect(title.locator('b')).toHaveText(first!)
    await expect(title.locator('.ig-gear')).toHaveAccessibleName('意图已锁定')
  })

test('系统减少动态时直接显示末项，窄屏打开所见进度，仍可用方向键复查条件', async ({ page }) => {
  const { panel, url, say, dialog } = await fixture(page, true)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(url)
  await expect(panel).toBeVisible()
  await say('查订单 SC20260519')
  const track = wheel(panel, 'flow')
  await expect(track).toContainText('任务完成')
  await expect(track).not.toHaveAttribute('data-playing', 'true')
  await expect(track.locator('[data-spin]')).toHaveCount(0)
  await action(track, '上一流程节点').click()
  await expect(track).toContainText('分派任务')
  await expect(panel.locator('.ig-main')).toHaveCSS('animation-name', 'none')
  await page.setViewportSize({ width: 360, height: 740 })
  await page.locator('.conversation .is-confirmed').click()
  const live = wheel(dialog, 'flow')
  await expect(live).toContainText('任务完成')
  await live.locator('.ig-window').press('Home')
  await live.locator('.ig-window').press('ArrowDown')
  await expect(live).toContainText('核对订单')
  await expect(live).toContainText('订单号 · 是')
  expect(await dialog.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
})

test('流程先查订单号再查地址，实时与回放同步对齐槽位，空值只显示未提供', async ({ page }) => {
  const { panel, url, say, dialog, flow, post } = await fixture(page, true)
  const check = '上海市徐汇区天平路100号'
  flow.nodes.splice(2, 0, {
    id: 'address',
    type: 'condition',
    label: '核实收货地址',
    x: 390,
    y: 140,
    value: 'address=' + check,
  })
  for (const edge of flow.edges) if (edge.source === 'verify') edge.target = 'address'
  for (const branch of ['yes', 'no'] as const)
    flow.edges.push({ id: 'address-' + branch, source: 'address', target: 'tool', branch })
  await post('/flows', flow)
  await say('修改地址 SC20260518 地址改为' + check)
  await page.goto(url)
  const verify = async (view: Locator) => {
    const track = wheel(view, 'flow')
    const slot = wheel(view, 'slots')
    await track.locator('.ig-window').press('Home')
    await action(track, '下一流程节点').click()
    await expect(track).toContainText('核对订单')
    await expect(slot).toHaveAttribute('data-tested', 'orderId')
    await expect(slot).toContainText('SC20260518')
    await action(track, '下一流程节点').click()
    await expect(track).toContainText('核实收货地址')
    await expect(track).toContainText('地址 · 是')
    await expect(slot).toHaveAttribute('data-tested', 'address')
    await expect(slot).toContainText(check)
    await action(track, '上一流程节点').click()
    await expect(slot).toHaveAttribute('data-tested', 'orderId')
  }
  await verify(panel)
  await panel.locator('.is-replay').click()
  await dialog.locator('.dr-filters').getByText('流程节点').click()
  await verify(dialog)
  await page.keyboard.press('Escape')
  await say('查物流 SC20260519')
  await expect(panel.locator('.ig-title')).toContainText('物流查询')
  const next = wheel(panel, 'flow').locator('.ig-window')
  await next.press('Home')
  await next.press('ArrowDown')
  await next.press('ArrowDown')
  await expect(wheel(panel, 'flow')).toContainText('地址 · 否')
  await expect(wheel(panel, 'slots')).toContainText('未提供')
  await expect(wheel(panel, 'slots')).not.toContainText(check)
})

test('锁定后的短回应仅带动齿轮，原意图保持，回放指向上轮且不借用槽值', async ({ page }) => {
  const { url, panel, dialog, state, say } = await fixture(page)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await say('查物流 SC20260519')
  const original = await state()
  await page.goto(url)
  const mobile = page.locator('.conversation .is-confirmed')
  const inspector = panel.locator('.ig-inspector')
  const gear = inspector.locator('.ig-gear')
  await expect(gear).toHaveAccessibleName('意图已锁定')
  await say('嗯')
  await expect(inspector).toHaveAttribute('data-transition', 'hold')
  await expect(gear).toHaveAttribute('data-phase', 'hold')
  await expect(inspector.locator('.ig-title')).toContainText('上次识别物流查询')
  await expect(inspector.locator('.is-swap')).toHaveCount(0)
  await expect(inspector.locator('.ig-main')).toHaveCSS('animation-name', 'none')
  const end = await state()
  expect(end.tasks).toEqual(original.tasks)
  expect(end.sessions[0].intents).toEqual(original.sessions[0].intents)
  await panel.locator('.is-replay').click()
  await dialog.locator('.dr-index [data-turn="2"]').first().click()
  const detail = dialog.locator('.dr-detail')
  await expect(detail).toContainText('短回应')
  await expect(detail).toContainText('物流查询')
  await expect(detail).toContainText('回看第 1 轮')
  await expect(detail.locator('.ig-gear')).toHaveAttribute('data-phase', 'hold')
  await expect(detail).not.toContainText('SC20260519')
  await expect(detail.locator('.ig-stack')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 390, height: 800 })
  await expect(mobile).toContainText('物流查询')
  await say('嗯')
  await expect(page.locator('.transcript').getByText('嗯', { exact: true })).toHaveCount(2)
  await expect(mobile.locator('.ig-gear')).toHaveAttribute('data-phase', 'hold')
  await expect(mobile.locator('b')).toHaveCSS('animation-name', 'none')
  await say('查订单 SC20260518', true)
  await expect(page.locator('.is-forecast')).toContainText('订单查询')
  await expect(mobile).toContainText('物流查询')
  await say('查订单 SC20260518')
  await expect(mobile).toContainText('订单查询')
  await expect(mobile.locator('.ig-gear')).toHaveAttribute('data-phase', 'shift')
})

test('长会话保留完整步数，纵向滚动和窄屏横向滚动都可以选中窗口外的条目', async ({ page }) => {
  const { panel, url, say, dialog } = await fixture(page, true)
  for (let n = 0; n < 24; n++) await say(n % 2 ? '查物流 SC20260519' : '查订单 SC20260518')
  await page.goto(url)
  await panel.locator('.is-replay').click()
  const index = dialog.locator('.dr-index')
  await expect(index).toHaveAttribute('data-windowed', 'true')
  const slider = dialog.getByRole('slider')
  const active = index.locator('[aria-current=step]')
  const rows = index.locator('button')
  const total = Number(await slider.getAttribute('max'))
  expect(total).toBeGreaterThan(150)
  expect(await rows.count()).toBeLessThan(40)
  await index.evaluate((el) => {
    el.scrollTop = el.scrollHeight * 0.5
  })
  const middle = index.locator('button[data-turn="13"]').first()
  await middle.click()
  await expect(active).toHaveAttribute('data-turn', '13')
  await middle.press('End')
  await expect(active).toHaveAttribute('data-turn', '24')
  await expect(active).toBeFocused()
  await expect(active).toBeInViewport({ ratio: 0.95 })
  await expect(slider).toHaveValue(String(total))
  await page.setViewportSize({ width: 375, height: 720 })
  await expect(active).toBeInViewport({ ratio: 0.95 })
  await slider.press('Home')
  await expect(active).toHaveAttribute('data-turn', '1')
  await expect(active).toBeInViewport({ ratio: 0.95 })
  await index.evaluate((el) => {
    el.scrollLeft = el.scrollWidth * 0.75
  })
  const later = index.locator('button[data-turn="19"]').first()
  await later.click()
  await expect(active).toHaveAttribute('data-turn', '19')
  await expect(active).toBeInViewport({ ratio: 0.95 })
  await later.press('ArrowRight')
  await expect(active).toBeFocused()
  await expect(active).toBeInViewport({ ratio: 0.95 })
  await dialog.locator('.dr-filters').getByText('工具与审批').click()
  await expect(active).toHaveAttribute('data-turn', '1')
  await expect(slider).toHaveValue('1')
  await expect(index).not.toHaveAttribute('data-windowed', 'true')
})

async function recordTrails(page: Page) {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => {
    const animate = Element.prototype.animate
    const seen = new WeakSet<Element>()
    Element.prototype.animate = function (frames, options) {
      const result = animate.call(this, frames, options)
      const layer = this.closest('.ig-transfer')
      if (layer && !seen.has(layer)) {
        seen.add(layer)
        const points = result.effect instanceof KeyframeEffect ? result.effect.getKeyframes() : []
        const at = (n: number) => {
          const p = new DOMMatrix(String(points.at(n)!.transform))
          const origin = layer.getBoundingClientRect()
          const el = document.elementFromPoint(p.m41 + origin.left, p.m42 + origin.top)
          return (
            el?.closest('.dt-entity')?.textContent ||
            el?.closest<HTMLElement>('.ig-wheel')?.dataset.kind ||
            (el?.closest('.is-slots') ? 'fields' : '?')
          )
        }
        const key = layer.closest('dialog') ? 'replay' : 'live'
        document.documentElement.dataset.trails =
          (document.documentElement.dataset.trails || '') + [key, result.id, at(0), at(-1)].join(':') + ';'
      }
      return result
    }
  })
  return () => page.evaluate(() => document.documentElement.dataset.trails ?? '')
}
test('同轮轮换意图时从各自原话连到槽位，实际分派才有调用粒子，回放不再发起业务', async ({ page }) => {
  const trails = await recordTrails(page)
  const { url, panel, dialog, say, state } = await fixture(page, true)
  await page.setViewportSize({ width: 1440, height: 1240 })
  await page.goto(url)
  await expect(page.locator('.composer textarea')).toBeVisible()
  await say('查订单 SC20260518，再查物流 SC20260519')
  const list = panel.getByRole('group', { name: '同轮意图' })
  const buttons = list.locator('button[aria-pressed]')
  await expect(buttons).toHaveCount(2)
  await expect(buttons.first()).toContainText('SC20260518')
  await expect(buttons.last()).toContainText('SC20260519')
  await expect(buttons.first()).toContainText('规划第 2 项')
  await expect(buttons.last()).toContainText('规划第 1 项')
  await expect.poll(trails).toContain('live:slot-bind:SC20260518:slots')
  await buttons.first().press('ArrowDown')
  await expect(buttons.last()).toBeFocused()
  await expect(buttons.last()).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(trails).toContain('live:slot-bind:SC20260519:slots')
  await expect.poll(trails, { timeout: 10000 }).toContain('live:slot-dispatch:slots:flow')
  const original = (await state()).tasks
  await panel.locator('.is-replay').click()
  const rows = dialog.locator('.dr-index button')
  await rows.filter({ hasText: '并列意图' }).click()
  await expect.poll(trails).toContain('replay:slot-bind:SC20260518:fields')
  await rows.filter({ hasText: '意图识别' }).click()
  await expect.poll(trails).toContain('replay:slot-bind:SC20260519:fields')
  await rows.filter({ hasText: '分派任务' }).last().click()
  await expect.poll(trails).toContain('replay:slot-dispatch:slots:flow')
  await dialog.getByRole('switch').click()
  await expect(page.locator('.ig-transfer')).toHaveCount(0)
  const stopped = await trails()
  await rows.filter({ hasText: '并列意图' }).click()
  await expect(dialog.locator('.is-slots')).toContainText('SC20260518')
  await dialog.getByRole('switch').click()
  await page.waitForTimeout(230)
  expect(await trails()).toBe(stopped)
  expect((await state()).tasks).toEqual(original)
})
test('更改地址等待审批、手动翻旧槽和重新进入会话都不会出现分派光点', async ({ page }) => {
  const trails = await recordTrails(page)
  const { url, panel, say, state } = await fixture(page)
  await page.goto(url)
  await expect(page.locator('.composer textarea')).toBeVisible()
  await say('修改地址 SC20260518 地址改为杭州市西湖区文三路 88 号')
  await expect(wheel(panel, 'flow')).toContainText('等待审批')
  await expect.poll(trails).toContain('live:slot-bind:SC20260518:slots')
  await expect.poll(trails).toContain('文三路')
  await wheel(panel, 'slots').locator('.ig-window').press('Home')
  await expect(wheel(panel, 'slots')).toContainText('SC20260518')
  expect(await trails()).not.toContain('slot-dispatch')
  expect((await state()).tasks[0].status).toBe('waiting_approval')
  await page.reload()
  await expect(wheel(panel, 'flow')).toContainText('等待审批')
  await page.waitForTimeout(250)
  expect(await trails()).toBe('')
})

test('换挡的标题、流程和槽位在上下两个方向都不会盖住前一行文字', async ({ page }) => {
  const { url, panel } = await fixture(page, true)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(url)
  await page.addStyleTag({
    content:
      '.ig-paper[data-spin],.ig-title b[data-rise],.ig-leaving { animation-play-state: paused !important }',
  })
  const draft = page.locator('.composer textarea')
  await draft.fill('查订单 SC20260518')
  await expect(panel.locator('.ig-title')).toContainText('订单查询')
  await draft.fill('查物流 SC20260519')
  const flow = wheel(panel, 'flow')
  const inspect = async (selector: string) =>
    panel.locator(selector).evaluate((box) => {
      const prior = box.querySelector<HTMLElement>('.ig-leaving')!
      const current = box.querySelector<HTMLElement>('.ig-paper, b[data-rise]')!
      const pair = [prior, current].map((item) =>
        item
          .getAnimations()
          .find((a) => a instanceof CSSAnimation && ['ig-arrive', 'ig-depart'].includes(a.animationName))!,
      )
      const frames = []
      const visible = box.getBoundingClientRect()
      for (let ms = 0; ms <= 420; ms += 10) {
        for (const animation of pair) animation.currentTime = ms
        if ([prior, current].some((item) => Number(getComputedStyle(item).opacity) < 0.08)) continue
        const a = prior.getBoundingClientRect(),
          b = current.getBoundingClientRect()
        const overlap = Math.min(a.bottom, b.bottom, visible.bottom) - Math.max(a.top, b.top, visible.top)
        if (overlap > 0.5) frames.push(ms)
      }
      return frames
    })
  await expect(panel.locator('.ig-wheel[data-kind="slots"] .ig-leaving')).toHaveAttribute(
    'data-value',
    'SC20260518',
  )
  const title = await inspect('.ig-name')
  const slot = await inspect('.ig-wheel[data-kind="slots"] .ig-window')
  await draft.press('Enter')
  await expect(flow).toHaveAttribute('data-playing', 'true')
  await action(flow, '暂停').click()
  const view = flow.locator('.ig-window')
  await view.press('End')
  await view.press('ArrowUp')
  const up = await inspect('.ig-wheel[data-kind="flow"] .ig-window')
  await view.press('ArrowDown')
  const down = await inspect('.ig-wheel[data-kind="flow"] .ig-window')
  expect({ title, slot, up, down }).toEqual({ title: [], slot: [], up: [], down: [] })
})
