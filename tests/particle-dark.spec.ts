import { test, expect } from '@playwright/test'
import * as fs from 'node:fs'
import * as path from 'node:path'

const prefsButton = (page: import('@playwright/test').Page) =>
  page.getByRole('button', { name: /^(外观与语言|Appearance & language)$/ })

test('深色主题下声场/流星画布均不拦截事件，控件可命中', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto('/studio#voice')

  await prefsButton(page).click()
  await page.getByRole('radio', { name: '深色', exact: true }).check()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.getByRole('radio', { name: '粒子', exact: true }).check()
  await expect(page.locator('html')).toHaveAttribute('data-sound-style', 'particles')
  await page.keyboard.press('Escape')

  const orb = page.locator('canvas.sound-field')
  await expect(orb).toBeAttached()
  await expect.soft(orb).toHaveCSS('pointer-events', 'none')

  const track = page.locator('.meteors')
  if (await track.count()) {
    await expect.soft(track).toHaveCSS('pointer-events', 'none')
    const engineCanvas = track.locator('canvas')
    if (await engineCanvas.count()) {
      await expect.soft(engineCanvas.first()).toHaveCSS('pointer-events', 'none')
    }
  }

  // Hit-test the primary voice control: elementFromPoint at its center must be
  // the control itself (or a descendant), never an overlay canvas.
  const control = page.getByRole('button', { name: '开始对话' })
  await expect(control).toBeVisible()
  const hit = await control.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return {
      tag: at?.tagName ?? null,
      isCanvas: at instanceof HTMLCanvasElement,
      insideControl: el.contains(at),
    }
  })
  expect(hit.isCanvas).toBe(false)
  expect(hit.insideControl).toBe(true)

  const out = path.join(process.cwd(), 'test-results', 'particle-dark-voice.png')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  await page.screenshot({ path: out })
  expect(errors).toEqual([])
})
