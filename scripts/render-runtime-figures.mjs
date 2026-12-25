// Optional high-resolution fallback for mobile clients that rasterize SVG previews.
import { readFileSync } from 'node:fs'
import { chromium } from '@playwright/test'
const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chromium' })
try {
  const page = await browser.newPage({ viewport: { width: 640, height: 1100 }, deviceScaleFactor: 3 })
  for (const locale of ['zh', 'en', 'ja']) {
    const name = 'docs/design/runtime-' + locale
    const src = readFileSync(name + '.svg').toString('base64')
    await page.setContent(
      `<body style="margin:0"><img style="display:block" src="data:image/svg+xml;base64,${src}"></body>`,
    )
    const figure = page.locator('img')
    await figure.evaluate((img) => img.decode())
    await figure.screenshot({ path: name + '.png' })
  }
} finally {
  await browser.close()
}
