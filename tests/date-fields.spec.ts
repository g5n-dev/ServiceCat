import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'

test.use({ timezoneId: 'America/Los_Angeles' })

async function calendarDays(page: Page, at: number) {
  return page.evaluate(
    (ts) =>
      [-1, 0, 1].map((offset) => {
        const d = new Date(ts)
        d.setDate(d.getDate() + offset)
        return [
          d.getFullYear(),
          String(d.getMonth() + 1).padStart(2, '0'),
          String(d.getDate()).padStart(2, '0'),
        ].join('-')
      }),
    at,
  )
}

async function checkFit(page: Page) {
  const overflow = await page
    .locator(
      '.exp-search > select,.df-period,.df-period select,.df-range,.df-range input,.df-help,.df-help button',
    )
    .evaluateAll((elements) =>
      elements.flatMap((el) => {
        const rect = el.getBoundingClientRect()
        const extra = el.scrollWidth - el.clientWidth
        return rect.width < 1 || rect.left < -1 || rect.right > innerWidth + 1 || extra > 1
          ? [{ element: el.tagName, left: rect.left, right: rect.right, extra }]
          : []
      }),
    )
  expect(overflow).toEqual([])
  await expect(page.locator('.df-period svg')).toBeVisible()
}

test('自定义日期按本地日历天筛选轮次与实验，支持单边、纠错、清除和返回', async ({ page }) => {
  const slug = 'dates-' + randomUUID().slice(0, 8)
  const password = randomUUID()
  const root = '/t/' + slug
  const tenant = await page.request.post('/api/tenants', { data: { name: '日期测试', slug, password } })
  expect(tenant.ok()).toBeTruthy()
  const post = async (path: string, data: unknown) => {
    const r = await page.request.post(root + '/api' + path, { data })
    expect(r.ok()).toBeTruthy()
    return r.json()
  }
  await post('/auth/login', { name: 'admin', password })
  const { id } = await post('/sessions', { agentId: 'mia', name: '日期样本' })
  await post('/sessions/' + id + '/messages', { text: '营业时间' })
  const snapshot: State = await (await page.request.get(root + '/api/state')).json()
  const message = snapshot.sessions.find((s) => s.id === id)!.messages.find((m) => m.text === '营业时间')!
  const report = await post('/quality/compare', { policy: snapshot.policy, name: '日期实验' })
  for (const [tab, label, selector, stamp] of [
    ['metrics', '统计时段', '.tm-item', message.createdAt],
    ['policy', '实验时段', '.pc-history', report.at],
  ] as const) {
    await page.goto(root + '/studio#quality?tab=' + tab)
    if (tab === 'metrics') await page.getByLabel('搜索轮次').fill('日期样本')
    else await page.getByRole('button', { name: '评测历史', exact: true }).click()
    const list = page.locator(selector)
    const select = page.getByLabel(label)
    await expect(list).toHaveCount(1)
    await select.selectOption('custom')
    const [yesterday, today, tomorrow] = await calendarDays(page, stamp)
    const start = page.getByLabel('开始日期'),
      end = page.getByLabel('结束日期')
    await end.fill(yesterday)
    await expect(list).toHaveCount(0)
    await end.fill(today)
    await start.fill(today)
    await expect(list).toHaveCount(1)
    if (tab === 'metrics') {
      await list.click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await page.goBack()
      await expect(start).toHaveValue(today)
      await expect(end).toHaveValue(today)
    }
    await checkFit(page)
    await start.fill(tomorrow)
    await expect(start).toHaveAttribute('aria-invalid', 'true')
    await expect(page.getByRole('alert')).toContainText('结束日期不能早于开始日期')
    await end.fill('')
    await expect(start).toHaveAttribute('aria-invalid', 'false')
    await expect(list).toHaveCount(0)
    await page.getByRole('button', { name: '清除日期' }).click()
    await expect(list).toHaveCount(1)
    await expect(select).toHaveValue('0')
    await expect(start).toHaveCount(0)
  }
})

test('320 像素下四套皮肤的明暗日期控件可操作，切至英文保持日期、样式和键盘焦点', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/studio#quality?tab=metrics')
  const prefs = page.getByRole('button', { name: '外观与语言', exact: true })
  const choose = (name: string) => page.getByRole('radio', { name, exact: true }).check()
  await page.getByLabel('统计时段').selectOption('custom')
  const accents = new Set<string>()
  for (const [mode, scheme] of [
    ['浅色', 'light'],
    ['深色', 'dark'],
  ]) {
    for (const skin of ['翡翠', '海蓝', '紫罗兰', '琥珀']) {
      await prefs.click()
      await choose(mode)
      await choose(skin)
      await page.keyboard.press('Escape')
      const input = page.getByLabel('开始日期')
      await input.click({ position: { x: 15, y: 15 } })
      await expect(input).toBeFocused()
      await input.fill('2024-02-29')
      await expect(input).toHaveCSS('color-scheme', scheme)
      accents.add(await input.evaluate((el) => getComputedStyle(el).accentColor))
      await checkFit(page)
    }
  }
  expect(accents.size).toBe(8)
  await prefs.click()
  await choose('English')
  await page.keyboard.press('Escape')
  await expect(page.getByLabel('Start date')).toHaveValue('2024-02-29')
  await page.getByLabel('End date').fill('2024-02-28')
  await expect(page.getByRole('alert')).toContainText('The end date')
  await checkFit(page)
  await page.getByRole('button', { name: 'Clear dates' }).click()
  await expect(page.getByLabel('Period', { exact: true })).toHaveValue('0')
  await page.goto('/studio#quality?tab=policy')
  await page.getByRole('button', { name: 'Comparison history' }).click()
  const period = page.getByLabel('Time range')
  await period.selectOption('custom')
  await page.getByLabel('End date').fill('2024-03-10')
  await checkFit(page)
  await period.selectOption('30')
  await expect(page.getByLabel('End date')).toHaveCount(0)
})

test('运营和标注统计沿用预设时段，窄屏可切换', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  for (const [route, label, option] of [
    ['overview', '时间范围', 'month'],
    ['insights', '时间范围', 'month'],
    ['quality?tab=annotations', '分发时间', '90'],
  ]) {
    await page.goto('/studio#' + route)
    const period = page.getByLabel(label)
    await period.selectOption(option)
    await expect(period).toHaveValue(option)
    await checkFit(page)
  }
})

test('桌面日历可翻月、从闰日用方向键跨月并确认，取消时还原触发按钮焦点', async ({ page }) => {
  await page.goto('/studio#quality?tab=metrics')
  await page.getByLabel('统计时段').selectOption('custom')
  const start = page.locator('.df-range input[type=date]').first()
  const trigger = page.locator('.df-trigger').first()
  const calendar = page.locator('.df-calendar:popover-open')
  const day = (date: string) => calendar.locator('[data-date="' + date + '"]')
  await start.fill('2024-02-29')
  await trigger.click()
  await expect(calendar).toBeVisible()
  await calendar.locator('.df-prev').click()
  await expect(day('2024-01-15')).toBeVisible()
  await calendar.locator('.df-next').click()
  await expect(day('2024-02-15')).toBeVisible()
  await day('2024-02-29').focus()
  await page.keyboard.press('ArrowRight')
  await expect(day('2024-03-01')).toBeFocused()
  await expect(start).toHaveValue('2024-02-29')
  await page.keyboard.press('Enter')
  await expect(start).toHaveValue('2024-03-01')
  await expect(calendar).toHaveCount(0)
  await trigger.click()
  await day('2024-03-01').focus()
  await page.keyboard.press('ArrowLeft')
  await expect(day('2024-02-29')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(calendar).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(start).toHaveValue('2024-03-01')
})

test('日历两端互相约束，允许同日、单侧清空并选择本地今天', async ({ page }) => {
  // UTC 已过午夜，洛杉矶仍是前一天。
  await page.clock.setFixedTime(new Date('2026-07-03T01:30:00Z'))
  await page.goto('/studio#quality?tab=metrics')
  await page.getByLabel('统计时段').selectOption('custom')
  const inputs = page.locator('.df-range input[type=date]')
  const triggers = page.locator('.df-trigger')
  const calendar = page.locator('.df-calendar:popover-open')
  const day = (date: string) => calendar.locator('[data-date="' + date + '"]')
  const [yesterday, today, tomorrow] = ['2026-07-01', '2026-07-02', '2026-07-03']
  await inputs.first().fill('2024-03-03')
  await inputs.last().fill('2024-03-05')
  await triggers.first().click()
  await expect(day('2024-03-06')).toBeDisabled()
  await day('2024-03-05').click()
  await expect(inputs.first()).toHaveValue('2024-03-05')
  await triggers.last().click()
  await expect(day('2024-03-04')).toBeDisabled()
  await expect(day('2024-03-05')).toBeEnabled()
  await calendar.locator('.df-reset').click()
  await expect(inputs.last()).toHaveValue('')
  await expect(inputs.first()).toHaveValue('2024-03-05')
  await inputs.first().fill(yesterday)
  await triggers.last().click()
  await calendar.locator('.df-today').click()
  await expect(inputs.last()).toHaveValue(today)
  await expect(inputs.first()).toHaveValue(yesterday)
  await inputs.last().fill(tomorrow)
  await triggers.first().click()
  await calendar.locator('.df-today').click()
  await expect(inputs.first()).toHaveValue(today)
  await expect(inputs.last()).toHaveValue(tomorrow)
})

test('320 × 568 窄屏桌面日历完整显示六周，弹层跟随明暗主题', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/studio#quality?tab=metrics')
  await page.getByLabel('统计时段').selectOption('custom')
  await page.locator('.df-range input[type=date]').first().fill('2022-10-15')
  const trigger = page.locator('.df-trigger').first()
  const calendar = page.locator('.df-calendar:popover-open')
  const surfaces = new Set<string>()
  for (const [name, scheme] of [
    ['浅色', 'light'],
    ['深色', 'dark'],
  ]) {
    await page.getByRole('button', { name: '外观与语言', exact: true }).click()
    await page.getByRole('radio', { name, exact: true }).check()
    await page.keyboard.press('Escape')
    await trigger.click()
    await expect(calendar).toBeInViewport({ ratio: 0.999 })
    await expect(calendar).toHaveCSS('color-scheme', scheme)
    for (const selector of [
      '.df-prev',
      '.df-next',
      '[data-date="2022-10-01"]',
      '[data-date="2022-10-31"]',
      '.df-today',
      '.df-reset',
    ]) {
      await expect(calendar.locator(selector)).toBeInViewport({ ratio: 0.999 })
    }
    surfaces.add(await calendar.evaluate((el) => getComputedStyle(el).backgroundColor))
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
  }
  expect(surfaces.size).toBe(2)
})

test('英文日历支持快捷键翻年和点击外部关闭，不改写输入值', async ({ page }) => {
  await page.goto('/studio#quality?tab=metrics')
  await page.getByRole('button', { name: '外观与语言', exact: true }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.locator('.df-period select').selectOption('custom')
  const start = page.getByLabel('Start date')
  await start.fill('2024-02-29')
  await start.press('Alt+ArrowDown')
  const cal = page.getByRole('dialog', { name: 'Choose date' })
  await expect(cal.locator('.df-month')).toContainText('February 2024')
  await page.keyboard.press('Shift+PageDown')
  await expect(cal.locator('[data-date="2025-02-28"]')).toBeFocused()
  await page.getByRole('heading').first().click()
  await expect(cal).toBeHidden()
  await expect(start).toHaveValue('2024-02-29')
})

test.describe('触屏', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 763 } })
  test('沿用原生日期输入，不叠加第二个日历按钮', async ({ page }) => {
    await page.goto('/studio#quality?tab=metrics')
    await page.getByLabel('统计时段').selectOption('custom')
    await expect(page.locator('.df-trigger').first()).toBeHidden()
    await page.getByLabel('开始日期').fill('2024-03-10')
    await expect(page.getByLabel('开始日期')).toHaveValue('2024-03-10')
    await checkFit(page)
  })
})
