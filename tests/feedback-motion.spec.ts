import { expect, test } from '@playwright/test'

test('按钮反馈 · 鼠标与键盘只动画图标和粒子层，减少动效及强制颜色立即停用', async ({ page }) => {
  await page.context().clearCookies()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/studio')
  const submit = page.getByRole('button', { name: '登录', exact: true })
  await expect(submit).toBeVisible()
  // Observe the real activation synchronously, before a slow worker can
  // miss the one-shot effects. Keep this local form in place for a retry.
  await submit.evaluate((el) => {
    el.addEventListener('click', (event) => {
      event.preventDefault()
      const animations = el.getAnimations({ subtree: true }).filter((a) => a.id.startsWith('action-'))
      const active = animations.map((a) => {
        const effect = a.effect as KeyframeEffect
        return [a.id, effect.target?.localName, effect.pseudoElement, effect.getTiming().iterations]
      })
      el.setAttribute('data-observed', JSON.stringify(active.sort()))
    })
  })
  const check = async (enabled: boolean) => {
    const active = enabled
      ? [
          ['action-sparks', 'button', '::before', 1],
          ['action-tap', 'svg', null, 1],
        ]
      : []
    await expect(submit).toHaveAttribute('data-observed', JSON.stringify(active))
    await submit.evaluate((el) => el.removeAttribute('data-observed'))
  }
  await submit.click()
  await check(true)
  await expect(submit).toBeFocused()
  await submit.press('Enter')
  await check(true)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect
    .poll(() =>
      submit.evaluate(
        (el) => el.getAnimations({ subtree: true }).filter((a) => a.id.startsWith('action-')).length,
      ),
    )
    .toBe(0)
  await submit.press('Space')
  await check(false)
  await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'active' })
  await page.waitForFunction(() => matchMedia('(forced-colors: active)').matches)
  await submit.click()
  await check(false)
  await page.emulateMedia({ forcedColors: 'none' })
  await page.waitForFunction(() => !matchMedia('(forced-colors: active)').matches)
  await submit.press('Enter')
  await check(true)
})

test('主按钮只扫光一次，等待期间保持忙碌，登录失败仅提示轻抖', async ({ page }) => {
  await page.context().clearCookies()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/studio')
  const submit = page.getByRole('button', { name: '登录', exact: true })
  const sheen = () =>
    submit.evaluate((el) => {
      const style = getComputedStyle(el, '::after')
      return [style.content, style.animationName, style.animationIterationCount, style.pointerEvents]
    })
  await page.getByLabel('账户名', { exact: true }).fill('测试用户')
  await page.getByLabel('密码', { exact: true }).fill('test-only')
  // 延迟入场期间按钮可能暂时静止。等它落位后再测悬停和忙碌状态的点击区域。
  await submit.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)))
  await submit.hover()
  await expect.poll(sheen).toEqual(['""', 'm-sheen', '1', 'none'])
  const bounds = await submit.boundingBox()
  let finish!: () => void
  const response = new Promise<void>((resolve) => (finish = resolve))
  await page.route('**/api/auth/login', async (route) => {
    await response
    await route.fulfill({ status: 503, json: { error: '登录服务暂不可用' } })
  })
  try {
    await submit.click()
    await expect(submit).toBeDisabled()
    await expect(submit).toHaveAttribute('aria-busy', 'true')
    await expect.poll(sheen).toEqual(['""', 'm-sheen', 'infinite', 'none'])
    expect(await submit.boundingBox()).toEqual(bounds)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect.poll(async () => (await sheen())[1]).toBe('none')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
  } finally {
    finish()
  }
  const alert = page.getByRole('alert')
  await expect(alert).toHaveText('登录服务暂不可用')
  await expect(alert).toHaveCSS('animation-name', 'm-shake')
  await expect(alert).toHaveCSS('animation-iteration-count', '1')
  await expect(submit).toBeEnabled()
  await expect(submit.locator('svg')).toHaveCSS('animation-name', 'm-shake')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(alert).toHaveCSS('animation-name', 'none')
  await expect(submit.locator('svg')).toHaveCSS('animation-name', 'none')
  await expect(alert).toBeVisible()
})

test('各类提示有独立图标和倒计时，新提示可替换退场中的提示，弹窗焦点不变', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 })
  await page.emulateMedia({ reducedMotion: 'no-preference', colorScheme: 'dark' })
  await page.goto('/studio#sessions/SC-8216')
  const composer = page.locator('.composer textarea')
  await composer.focus()
  await page.clock.install({ time: new Date('2026-01-01T10:00:00Z') })
  await page.clock.pauseAt(new Date('2026-01-01T10:00:01Z'))
  const notice = page.locator('.notice')
  const show = async (tone: string, text: string) => {
    await page.evaluate((detail) => window.dispatchEvent(new CustomEvent('notice', { detail })), {
      tone,
      text,
    })
    await expect(notice).toHaveText(text)
    await expect(notice).toHaveAttribute('data-tone', tone)
    await expect(notice).toHaveCSS('pointer-events', 'none')
  }
  await show('success', '页面链接已复制')
  await expect(notice.locator('svg path')).toHaveCSS('animation-name', 'm-check')
  await expect(notice.locator('i')).toHaveCSS('animation-duration', '3.4s')
  await page.clock.fastForward(3400)
  await expect(notice).toHaveCSS('animation-name', 'm-toast-out')
  await show('error', '连接中断，请检查网络后重试')
  await expect(notice.locator('.notice-icon')).toHaveCSS('animation-name', 'm-shake')
  await expect(notice).toHaveAttribute('aria-live', 'assertive')
  await page.clock.fastForward(5500)
  await expect(notice).toBeVisible()
  await page.clock.fastForward(100)
  await expect(notice).toHaveCSS('animation-name', 'm-toast-out')
  await page.clock.fastForward(200)
  await expect(notice).toHaveCount(0)
  await show(
    'warning',
    '不支持此文件类型。支持 PNG、JPG、WebP、TXT、CSV 和 Markdown，每个文件不超过 2 MB，最多 3 个',
  )
  await expect(notice.locator('.notice-icon')).toHaveCSS('animation-name', 'm-halo')
  await expect(notice.locator('i')).toHaveCSS('animation-duration', '4.8s')
  await expect(notice).toBeInViewport({ ratio: 1 })
  const box = (await notice.boundingBox())!
  expect(box.y + box.height).toBeLessThan((await composer.boundingBox())!.y)
  await expect(composer).toBeFocused()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(notice.locator('.notice-icon')).toHaveCSS('animation-name', 'none')
  await expect(notice.locator('i')).toBeHidden()
  await page.keyboard.press('Control+k')
  const field = page.locator('.command input')
  await expect(field).toBeFocused()
  await show('info', '操作已提交')
  await expect(notice.locator('.lucide-info')).toBeVisible()
  await expect(notice).toHaveCSS('animation-name', 'none')
  await expect(field).toBeFocused()
  await page.clock.fastForward(3400)
  await expect(notice).toHaveCount(0)
})
