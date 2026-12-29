import { globSync, readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

test('文档插图能独立解码，标注留在画布内且不相互遮挡', async ({ page }) => {
  const files = globSync('docs/design/*.svg')
  expect(files.length).toBeGreaterThan(0)
  for (const file of files) {
    const errors = await page.evaluate(
      async (source) => {
        const image = new Image()
        image.src = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml' }))
        try {
          await image.decode()
        } finally {
          URL.revokeObjectURL(image.src)
        }
        const root = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement
        document.body.replaceChildren(document.importNode(root, true))
        await document.fonts.ready
        const svg = document.querySelector('svg')!
        const frame = svg.getBoundingClientRect()
        const labels = Array.from(svg.querySelectorAll('text'), (node) => ({
          value: node.textContent,
          rect: node.getBoundingClientRect(),
        }))
        const issues: string[] = []
        if (!labels.length) issues.push('no labels')
        for (const [i, { value, rect: a }] of labels.entries()) {
          if (a.x < frame.x || a.y < frame.y || a.right > frame.right || a.bottom > frame.bottom)
            issues.push('out of bounds ' + value)
          for (const { value: other, rect: b } of labels.slice(i + 1)) {
            // Fonts include some leading above and below the glyphs.
            if (
              Math.min(a.right, b.right) - Math.max(a.x, b.x) > 1 &&
              Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 4
            )
              issues.push(`overlap: ${value} / ${other}`)
          }
        }
        return issues
      },
      readFileSync(file, 'utf8'),
    )
    await expect(page.locator('body > svg'), file).toBeVisible()
    expect(errors, file).toEqual([])
  }
})

test('三语运行时与两种语音主路在手机上等比显示，运行时提供三倍 PNG', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  for (const locale of ['zh', 'en', 'ja']) {
    for (const name of ['runtime', 'voice-cascade', 'voice-realtime']) {
      const stem = 'docs/design/' + name + '-' + locale
      const svg = readFileSync(stem + '.svg', 'utf8')
      const size = await page.evaluate((source) => {
        const root = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement
        document.body.replaceChildren(document.importNode(root, true))
        document.body.style.margin = '0'
        const graphic = document.querySelector('svg')!
        graphic.style.cssText = 'width:100%;height:auto;display:block'
        const rect = graphic.getBoundingClientRect()
        const scale = rect.width / graphic.viewBox.baseVal.width
        const sizes = Array.from(
          graphic.querySelectorAll('text'),
          (el) => parseFloat(getComputedStyle(el).fontSize) * scale,
        )
        return { width: rect.width, height: rect.height, min: Math.min(...sizes) }
      }, svg)
      await expect(page.locator('body > svg'), stem).toBeInViewport({ ratio: 0.99 })
      expect(size.width, stem).toBe(390)
      expect(size.height, stem).toBeLessThanOrEqual(844)
      expect(size.min, stem).toBeGreaterThanOrEqual(12)
      if (name === 'runtime') {
        const png = readFileSync(stem + '.png')
        expect(png.readUInt32BE(16)).toBe(1800)
        expect(png.readUInt32BE(20) / 1800).toBeCloseTo(size.height / size.width, 3)
      }
    }
  }
})
