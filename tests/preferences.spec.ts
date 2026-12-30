import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'

const prefs = (page: Page) => page.getByRole('button', { name: /^(外观与语言|Appearance & language)$/ })
const choose = (page: Page, name: string) => page.getByRole('radio', { name, exact: true }).check()

test('旧主题沿用，系统变化、快捷开关与跨标签页切换保持一致', async ({ page, context }) => {
  await page.addInitScript(() => localStorage.setItem('theme', 'dark'))
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/studio')
  const root = page.locator('html')
  await expect(root).toHaveAttribute('data-theme', 'dark')
  const mirror = await context.newPage()
  await mirror.goto('/studio')
  await expect(prefs(mirror)).toBeVisible()
  await prefs(page).click()
  await choose(page, '跟随系统')
  await expect(root).toHaveAttribute('data-theme', 'light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(root).toHaveAttribute('data-theme', 'dark')
  await choose(page, '海蓝')
  await choose(page, 'English')
  await expect(page.getByRole('dialog')).toHaveAccessibleName('Appearance & language')
  await expect(mirror.locator('html')).toHaveAttribute('lang', 'en')
  await expect(mirror.locator('html')).toHaveAttribute('data-skin', 'blue')
  await mirror.close()
  await page.keyboard.press('Escape')
  await expect(prefs(page)).toBeFocused()
  await page.locator('.theme-quick').click()
  await expect(root).toHaveAttribute('data-theme', 'light')
  await page.reload()
  await expect(root).toHaveAttribute('lang', 'en')
  await expect(root).toHaveAttribute('data-skin', 'blue')
  await expect(root).toHaveAttribute('data-theme', 'light')
  await prefs(page).click()
  await expect(page.getByRole('radio', { name: 'Light' })).toBeChecked()
  await choose(page, '简体中文')
  await expect(root).toHaveAttribute('lang', 'zh-CN')
})

test('客服喵可跟随主题或独立换色，头像、耳麦、虚拟形象与标签页同步', async ({ page, context }) => {
  await page.goto('/studio#voice?tab=avatar')
  const brand = page.locator('.brand img')
  const field = page.locator('canvas.sound-field')
  await expect(page.locator('.v-switch .active')).toHaveText('虚拟形象')
  const mirror = await context.newPage()
  await mirror.goto('/studio')
  await mirror.getByRole('button', { name: '运营助手', exact: true }).click()
  const assistant = mirror.getByRole('dialog', { name: '运营助手' })
  await expect(assistant).toBeVisible()
  await prefs(page).click()
  const colors = new Set<string>()
  for (const name of ['翡翠', '海蓝', '紫罗兰', '琥珀']) {
    await page.getByRole('button', { name: '客服喵 · ' + name }).click()
    const url = await brand.getAttribute('src')
    expect(url).toBeTruthy()
    await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', url!)
    await expect(mirror.locator('.brand img')).toHaveAttribute('src', url!)
    await expect(assistant.locator('header img')).toHaveAttribute('src', url!)
    await expect(mirror.locator('.topbar img')).toHaveCount(1)
    for (const selector of ['.v-person .avatar img', '.pref-preview img']) {
      await expect(page.locator(selector)).toHaveAttribute('src', url!)
    }
    // Sample the actual SVG. A changing URL alone doesn't guarantee a different image.
    const pixels = await brand.evaluate(async (image: HTMLImageElement) => {
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 176
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(image, 0, 0, 176, 176)
      const sample = (x: number, y: number) => Array.from(ctx.getImageData(x * 4, (y + 2.5) * 4, 1, 1).data)
      return {
        coat: sample(20, 12),
        visor: sample(20, 23),
        pad: sample(36, 14),
        tip: sample(40.5, 3.5),
        mic: sample(26, 34),
      }
    })
    expect(pixels.visor).toEqual([255, 255, 255, 255])
    expect(pixels.pad).toEqual(pixels.mic)
    expect(pixels.pad[3]).toBe(255)
    expect(pixels.tip[3]).toBe(255)
    expect(pixels.pad).not.toEqual(pixels.coat)
    colors.add(pixels.coat.join(','))
    await expect
      .poll(() =>
        field.evaluate((canvas: HTMLCanvasElement) => {
          const size = canvas.width
          return Array.from(canvas.getContext('2d')!.getImageData(size * 0.49, size * 0.415, 1, 1).data)
        }),
      )
      .toEqual(pixels.coat)
  }
  expect(colors.size).toBe(4)
  await mirror.close()
  const fixed = await brand.getAttribute('src')
  await choose(page, '海蓝')
  await page.reload()
  await expect(brand).toHaveAttribute('src', fixed!)
  await prefs(page).click()
  await expect(page.getByRole('button', { name: '客服喵 · 琥珀' })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '跟随主题' }).click()
  await expect(brand).toHaveAttribute('src', /#blue$/)
  await choose(page, '紫罗兰')
  await expect(brand).toHaveAttribute('src', /#violet$/)
})

test('四套皮肤的明暗配色对比度和窄屏交互', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 660 })
  await page.goto('/studio')
  await prefs(page).click()
  const dialog = page.getByRole('dialog')
  const root = page.locator('html')
  const skinSlug: Record<string, string> = { 翡翠: 'emerald', 海蓝: 'blue', 紫罗兰: 'violet', 琥珀: 'amber' }
  const themeSlug: Record<string, string> = { 浅色: 'light', 深色: 'dark' }
  const sampleSkin = (el: HTMLElement) => {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const ctx = canvas.getContext('2d')!
    function luminance(color: string) {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
      const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, (channel) => {
        const v = channel / 255
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    function contrast(style: CSSStyleDeclaration) {
      const a = luminance(style.color),
        b = luminance(style.backgroundColor)
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    }
    const active = getComputedStyle(el.querySelector('.pref-skins label:has(:checked)')!)
    const bubble = getComputedStyle(el.querySelector('.pref-preview div:last-child')!)
    return {
      accent: active.color,
      accentRatio: contrast(active),
      fillRatio: contrast(bubble),
      overflow: el.scrollWidth - el.clientWidth,
    }
  }
  const accents = new Set<string>()
  for (const mode of ['浅色', '深色']) {
    await choose(page, mode)
    await expect(root).toHaveAttribute('data-theme', themeSlug[mode])
    for (const name of ['翡翠', '海蓝', '紫罗兰', '琥珀']) {
      await choose(page, name)
      await expect(root).toHaveAttribute('data-skin', skinSlug[name])
      // Wait until the chosen skin/theme variables are actually applied before
      // reading computed contrast; no fixed sleep.
      let sample: { accent: string; accentRatio: number; fillRatio: number; overflow: number }
      await expect
        .poll(
          async () => {
            sample = await dialog.evaluate(sampleSkin)
            return sample.accentRatio >= 4.5 && sample.fillRatio >= 4.5
          },
          { timeout: 3000, intervals: [50] },
        )
        .toBe(true)
      accents.add(sample!.accent)
      expect(sample!.overflow).toBeLessThanOrEqual(1)
      expect(sample!.accentRatio).toBeGreaterThanOrEqual(4.5)
      expect(sample!.fillRatio).toBeGreaterThanOrEqual(4.5)
    }
  }
  expect(accents.size).toBe(8)
  await choose(page, 'English')
  const done = dialog.getByRole('button', { name: 'Done' })
  await expect(done).toBeVisible()
  // The dialog scrolls internally on short viewports; bring the primary action
  // into the scroll container before the in-viewport check.
  await done.scrollIntoViewIfNeeded()
  await expect(done).toBeInViewport()
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await done.click()
  await expect(dialog).not.toBeVisible()
})

test('登录前偏好按租户继承一次，客户偏好不影响员工和登录页', async ({ page, request }) => {
  const slug = 'pref-' + randomUUID().slice(0, 8)
  const tenant = await request.post('/api/tenants', {
    data: { name: '偏好隔离', slug, password: randomUUID() },
  })
  expect(tenant.ok()).toBeTruthy()
  const root = page.locator('html')
  await page.goto('/chat')
  await prefs(page).click()
  await choose(page, '琥珀')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '以访客身份咨询' }).click()
  await expect(page.locator('.portal')).toBeVisible()
  await expect(root).toHaveAttribute('data-skin', 'amber')
  await prefs(page).click()
  await choose(page, '紫罗兰')
  await choose(page, 'English')
  await page.keyboard.press('Escape')
  await page.goto('/studio')
  await expect(page.locator('.topbar')).toBeVisible()
  await expect(root).toHaveAttribute('data-skin', 'amber')
  await expect(root).toHaveAttribute('lang', 'zh-CN')
  await page.goto('/t/' + slug + '/studio')
  await expect(root).toHaveAttribute('data-skin', 'emerald')
  await prefs(page).click()
  await choose(page, '海蓝')
  await page.goto('/chat')
  await expect(page.locator('.portal')).toBeVisible()
  await expect(root).toHaveAttribute('data-skin', 'violet')
  await expect(root).toHaveAttribute('lang', 'en')
  await page.request.post('/api/client/auth/logout', { data: {} })
  await page.reload()
  await expect(page.getByRole('button', { name: '以访客身份咨询' })).toBeVisible()
  await expect(root).toHaveAttribute('data-skin', 'amber')
})
