import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test('手机收起的导航不接收 Tab，展开后焦点只在菜单内循环，横竖屏切换解除遮罩', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 })
  await page.goto('/studio#capabilities')
  await expect(button(page, '注册能力')).toBeVisible()
  const trigger = button(page, '打开导航')
  await page.keyboard.press('Tab')
  await expect(trigger).toBeFocused()
  await page.keyboard.press('Enter')
  const nav = page.getByRole('dialog', { name: '工作空间导航' })
  await expect(button(page, '能力中心')).toBeFocused()
  await expect(nav).toBeInViewport()
  // A locator may still match an inert node. Exercise the actual focus behavior.
  await page
    .locator('main button:enabled')
    .first()
    .evaluate((el: HTMLElement) => el.focus())
  await expect(button(page, '能力中心')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(button(page, '能力中心子菜单')).toBeFocused()
  const close = button(page, '收起菜单')
  await close.focus()
  await page.keyboard.press('Shift+Tab')
  await expect(nav.getByRole('button').last()).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(close).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await trigger.click()
  await page.setViewportSize({ width: 1200, height: 800 })
  await expect(nav).toHaveCount(0)
  await expect(button(page, '注册能力')).toBeVisible()
  await expect(button(page, '能力中心')).toBeInViewport()
  await page.setViewportSize({ width: 320, height: 568 })
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.sidebar')).toHaveJSProperty('inert', true)
  await trigger.click()
  await close.click()
  await expect(trigger).toBeFocused()
})

test('不预先点输入框，快捷键可直接输入、选择并返回，注册表单按 Esc 恢复焦点', async ({ page }) => {
  await page.goto('/studio#capabilities')
  const register = button(page, '注册能力')
  await register.click()
  await page.keyboard.type('Stock')
  await expect(page.getByLabel('能力名称')).toHaveValue('Stock')
  await page.keyboard.press('Escape')
  await expect(register).toBeFocused()
  await page.keyboard.press('Control+k')
  await expect(page.locator('.command input')).toBeFocused()
  await page.keyboard.type('MCP')
  await expect(page.locator('.command input')).toHaveValue('MCP')
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('dialog').getByRole('button', { name: /MCP 工具/ })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/#capabilities\?tab=mcp$/)
  await button(page, '搜索工作空间').click()
  await page.keyboard.press('Escape')
  await expect(button(page, '搜索工作空间')).toBeFocused()
})

test('搜索能定位连接器管理和沙盒评估，关闭后不自动执行，返回原页', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const sent: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST') sent.push(r.url())
  })
  await page.goto(prefix + '/studio#overview')
  await expect(button(page, '搜索工作空间')).toBeVisible()
  for (const [query, title, slug] of [
    ['连接器', '管理连接器', 'capabilities'],
    ['沙盒', '沙盒评估', 'evaluations'],
  ]) {
    await page.keyboard.press('Control+k')
    await expect(page.locator('.command input')).toBeFocused()
    await page.keyboard.insertText(query)
    await page.keyboard.press('Enter')
    await expect(page.getByRole('dialog', { name: title })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page).toHaveURL(new RegExp('#' + slug + '$'))
    await button(page, '返回上一页').click()
    await expect(page).toHaveURL(/#overview$/)
  }
  expect(sent.filter((url) => /connections|evaluations/.test(url))).toEqual([])
})

test('运营助手在窄屏和横屏不会盖住表单，导航覆盖面板期间保留输入', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/studio#capabilities')
  const cat = button(page, '运营助手')
  for (const [width, height] of [
    [320, 568],
    [720, 320],
    [1440, 900],
    [390, 700],
  ]) {
    await page.setViewportSize({ width, height })
    await expect(cat).toBeInViewport()
    const bottom = await cat.evaluate((el) => el.getBoundingClientRect().bottom)
    const top = await page.getByRole('main').evaluate((el) => el.getBoundingClientRect().top)
    expect(bottom).toBeLessThanOrEqual(top)
  }
  await cat.click()
  const draft = page.getByLabel('配置需求', { exact: true })
  await draft.fill('仅保留在浏览器')
  await button(page, '打开导航').click()
  await page
    .locator('#ops-panel textarea')
    .first()
    .evaluate((el: HTMLElement) => el.focus())
  await expect(button(page, '能力中心')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(draft).toHaveValue('仅保留在浏览器')
  await button(page, '收起助手').click()
  await expect(cat).toBeFocused()
})

test('通知区分同一能力下两位客户的沙盒和非沙盒任务，点开后核对任务编号', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const base = prefix + '/api'
  for (const [i, order] of ['SC20260518', 'SC20260519'].entries()) {
    const res = await page.request.post(base + '/sessions', {
      data: {
        name: '客户' + (i + 1),
        channel: 'phone',
        agentId: 'mia',
        simulation: i ? { delayMs: 0, fail: false, sandbox: { tools: {} } } : undefined,
      },
    })
    const { id } = await res.json()
    expect(
      (
        await page.request.post(base + '/sessions/' + id + '/messages', {
          data: { text: '取消订单 ' + order },
        })
      ).ok(),
    ).toBeTruthy()
  }
  const state: State = await (await page.request.get(base + '/state')).json()
  const sandbox = state.tasks.find((t) => t.sandbox)!
  expect(sandbox.status).toBe('waiting_approval')
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto(prefix + '/studio#overview')
  await button(page, '通知').click()
  const list = page.getByRole('dialog', { name: '待办与异常' })
  await expect(list.getByRole('button', { name: /客户1/ })).toContainText('非沙盒 · 待审批')
  const item = list.getByRole('button', { name: /客户2/ })
  await expect(item).toContainText(sandbox.id)
  await expect(item.locator('small')).toHaveText('沙盒 · 待审批')
  expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await item.click()
  await expect(page.locator('.op-detail')).toContainText(sandbox.id)
  await expect(page.locator('.op-detail')).toContainText('沙盒')
})

test('自定义意图分类可用 audio、history、interruptions，不会跳到语音设置', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const keys = ['audio', 'history', 'interruptions']
  for (const key of keys) {
    const name = '客户自定义' + key
    const r = await page.request.post(prefix + '/api/rules', {
      data: {
        id: randomUUID(),
        type: key + '.custom',
        name,
        enabled: true,
        priority: 10,
        keywords: [name],
        risk: 'low',
        capabilityId: 'knowledge.query',
      },
    })
    expect(r.ok()).toBeTruthy()
  }
  await page.goto(prefix + '/studio#intents')
  for (const key of keys) {
    await page.locator('.sidebar').getByRole('button', { name: key, exact: true }).click()
    await expect(page).toHaveURL(new RegExp('#intents\\?tab=' + key + '$'))
    await expect(page.getByRole('main')).toContainText('客户自定义' + key)
  }
})

test.describe('触屏导航', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 568 } })
  test('触摸菜单、任务状态、清除筛选和遮罩，切换方向时输入区仍可点按', async ({ page }) => {
    await page.goto('/studio#overview')
    const menu = button(page, '打开导航')
    await menu.tap()
    const nav = page.getByRole('dialog', { name: '工作空间导航' })
    await nav.getByRole('button', { name: '业务操作子菜单' }).tap()
    await nav.getByRole('button', { name: '待审批', exact: true }).tap()
    await expect(page).toHaveURL(/#executions\?tab=approval$/)
    const reset = page.locator('.op-context').getByRole('button', { name: '清除筛选' })
    await expect(reset).toBeVisible()
    expect((await reset.boundingBox())!.height).toBeGreaterThanOrEqual(32)
    await reset.tap()
    await expect(reset).toHaveCount(0)
    await menu.tap()
    await page.touchscreen.tap(288, 240)
    await expect(nav).toHaveCount(0)
    await menu.tap()
    await nav.getByRole('button', { name: '仿真调试', exact: true }).tap()
    const input = page.getByPlaceholder('也可以输入文字与智能体对话')
    const composer = page.locator('.voice-footer form')
    await expect(input).toBeInViewport({ ratio: 1 })
    await input.tap()
    await page.keyboard.insertText('只输入不发送')
    // Reproduce the scroll position when a phone moves the focused field
    // to the top of the visible area to make room for the keyboard.
    await input.evaluate((el) => el.scrollIntoView({ block: 'start' }))
    await expect(input).toBeInViewport({ ratio: 1 })
    await page.setViewportSize({ width: 720, height: 320 })
    await expect(input).toHaveValue('只输入不发送')
    await expect(input).toBeFocused()
    await expect(input).toBeInViewport({ ratio: 1 })
    await expect(composer).toBeInViewport({ ratio: 1 })
    await input.tap()
    await expect(input).toBeFocused()
    await page.setViewportSize({ width: 320, height: 568 })
    await expect(input).toHaveValue('只输入不发送')
    await expect(input).toBeFocused()
    await expect(input).toBeInViewport({ ratio: 1 })
    await expect(composer).toBeInViewport({ ratio: 1 })
  })
})

test('外观设置关闭后立即转到知识星图的下拉框，下一帧不会抢回焦点', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 660 })
  await page.goto('/studio#knowledge?tab=ontology')
  const select = page.getByRole('combobox', { name: '实体类型', exact: true })
  await expect(select).toBeVisible()
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: '深色' }).check()
  // Move to the next field as soon as the dialog unmounts. Check after
  // rendering so a stale deferred focus callback can't pass by racing expect.
  await select.evaluate((field: HTMLSelectElement) => {
    const modal = document.querySelector('dialog[open]')!
    const observer = new MutationObserver(() => {
      if (modal.isConnected) return
      observer.disconnect()
      field.focus()
    })
    observer.observe(document.body, { childList: true })
  })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
  await expect(select).toBeFocused({ timeout: 1500 })
})
