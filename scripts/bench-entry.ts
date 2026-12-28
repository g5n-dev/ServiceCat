// npm run build && node --import tsx scripts/bench-entry.ts [dist-directory]
// Count unique requested JS assets. gzip is estimated per file, not wire traffic.
import assert from 'node:assert/strict'
import { accessSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { chromium } from '@playwright/test'
import express from 'express'
import { benchmark } from './bench-local.ts'

const root = resolve(process.argv[2] || 'dist')
accessSync(join(root, 'index.html'))
const viewport = { width: 360, height: 720 }
const result = await benchmark(async ({ app, origin, cookie }) => {
  app.use(express.static(root))
  app.get('/{*path}', (_, res) => res.sendFile('index.html', { root }))
  const browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || 'chrome',
    args: ['--no-proxy-server'],
  })
  try {
    const page = await browser.newPage({ baseURL: origin, viewport, locale: 'zh-CN' })
    const [name, value] = cookie.split('=')
    await page.context().addCookies([{ name, value, url: origin }])
    await page.route(
      (url) => url.origin !== origin,
      (route) => route.abort(),
    )
    const scripts = new Set<string>()
    page.on('request', (request) => {
      const url = new URL(request.url())
      if (url.origin === origin && /^\/assets\/[^/]+\.js$/.test(url.pathname)) scripts.add(url.pathname)
    })
    function sample() {
      assert.ok(scripts.size, 'Expected a production JS entry')
      let bytes = 0
      let gzipBytes = 0
      for (const file of scripts) {
        const data = readFileSync(join(root, file))
        bytes += data.length
        gzipBytes += gzipSync(data).length
      }
      return { files: scripts.size, bytes, gzipBytes }
    }
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto('/studio#overview')
    await button('自定义指标').click()
    await page.locator('.dm-editor').waitFor()
    const overview = sample()

    // Measure the three customer stages cumulatively from /chat.
    scripts.clear()
    await page.goto('/chat')
    await button('以访客身份咨询').waitFor()
    const login = sample()
    await button('以访客身份咨询').click()
    await page.getByLabel('输入消息').waitFor()
    const guest = sample()
    await button('外观与语言').click()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await button('Done').click()
    await page.getByLabel('Type a message').waitFor()
    return { viewport, overview, chat: { login, guest, english: sample() } }
  } finally {
    await browser.close()
  }
})
console.log(JSON.stringify(result, null, 2))
