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
    expect(errors, file).toEqual([])
  }
})
