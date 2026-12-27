// Run from a directory containing a trusted local Studio build in ./dist.
// tsx scripts/bench-sandbox-render.ts [rounds=3] [paged|baseline]
// Both modes exercise the real localhost API. Mode only changes the DOM assertions.
import assert from 'node:assert/strict'
import { accessSync } from 'node:fs'
import { cpus } from 'node:os'
import { chromium, type Page } from '@playwright/test'
import express from 'express'
import type { SandboxEvaluation } from '../sandbox.ts'
import { benchmark, count } from './bench-local.ts'
import { latency } from './bench-stats.ts'

const rounds = count(process.argv[2], 3, 'rounds')
const mode = process.argv[3] || 'paged'
assert.ok(
  process.argv.length <= 4 && rounds <= 20 && ['baseline', 'paged'].includes(mode),
  'Expected rounds [1..20], mode [baseline|paged]',
)
accessSync('dist/index.html')
const path = '/api/evaluations/run'
const viewport = { width: 1440, height: 900 }
const model = 'Z'.repeat(8000)
const cases = Array.from({ length: 1000 }, (_, i) => ({
  id: 'large-' + (i + 1),
  agentId: 'mia',
  expected: i % 10 === 9 ? 'order.query' : 'unknown',
  text: '第' + (i + 1) + '项 你喜欢什么颜色',
}))

// The two animation frames give the browser a paint opportunity. These
// timings exclude backend work, transport and the browser's JSON decode.
async function observe(page: Page) {
  await page.evaluate((path) => {
    const probe = {
      decoded() {
        performance.mark('decoded')
        const root = document.querySelector('.sandbox-evaluation')!
        const observer = new MutationObserver(() => {
          if (!root.querySelector('article')) return
          performance.mark('mounted')
          observer.disconnect()
          requestAnimationFrame(() => requestAnimationFrame(() => performance.mark('report-frame')))
        })
        observer.observe(root, { childList: true, subtree: true })
      },
    }
    const read = Response.prototype.json
    Response.prototype.json = async function () {
      const body = await read.call(this)
      if (this.url === location.origin + path && this.ok) probe.decoded()
      return body
    }
    // Streaming clients decode chunks before parsing the complete array.
    const parse = JSON.parse
    JSON.parse = (text, reviver) => {
      const body = parse(text, reviver)
      if (typeof text === 'string' && text.length >= 8_000_000 && text.startsWith('[')) probe.decoded()
      return body
    }
  }, path)
}

async function filter(page: Page, failed: boolean) {
  const stats = await page.getByLabel('仅看未通过').evaluate(async (input) => {
    const root = input.closest('.sandbox-evaluation')!
    const checkbox = input as HTMLInputElement
    const start = performance.now()
    checkbox.click()
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    const ms = performance.now() - start
    return {
      ms,
      rows: root.querySelectorAll('article').length,
      checked: checkbox.checked,
      first: root.querySelector('article strong')?.textContent,
    }
  })
  assert.equal(stats.checked, failed)
  assert.equal(stats.first, cases[failed ? 9 : 0].text)
  assert.equal(stats.rows, mode === 'paged' ? 20 : failed ? 100 : 1000)
  return stats.ms
}

async function measure(page: Page) {
  await page.evaluate(() => performance.clearMarks())
  const pending = page.waitForResponse(path)
  await page.getByRole('button', { name: '运行沙盒评估', exact: true }).click()
  const response = await pending
  assert.equal(response.status(), 200)
  assert.deepEqual(response.request().postDataJSON(), { sandbox: { tools: {}, model } })
  await page.waitForFunction(() => performance.getEntriesByName('report-frame').length === 1)
  const display = await page.evaluate(() => {
    const root = document.querySelector('.sandbox-evaluation')!
    const decoded = performance.getEntriesByName('decoded')[0].startTime
    return {
      mountMs: performance.getEntriesByName('mounted')[0].startTime - decoded,
      frameMs: performance.getEntriesByName('report-frame')[0].startTime - decoded,
      articles: root.querySelectorAll('article').length,
      elements: root.querySelectorAll('*').length,
      textLength: root.textContent!.length,
      mockBodies: root.querySelectorAll('article pre').length,
    }
  })
  assert.equal(display.articles, mode === 'paged' ? 20 : 1000)
  assert.equal(display.mockBodies, mode === 'paged' ? 0 : 1000)
  const failedMs = await filter(page, true)
  const restoreMs = await filter(page, false)
  // Inspect the complete response outside all measured windows.
  const raw = await response.body()
  assert.ok(raw.length >= 8_000_000 && raw.length <= 8 * 1024 * 1024)
  const rows: SandboxEvaluation[] = JSON.parse(raw.toString())
  assert.equal(rows.length, cases.length)
  rows.forEach((row, i) => {
    assert.equal(row.id, cases[i].id)
    assert.equal(row.actual, 'unknown')
    assert.equal(row.passed, cases[i].expected === 'unknown')
    assert.deepEqual(row.steps, [{ capabilityId: '$model', status: 'simulated', result: model }])
  })
  await page.getByRole('button', { name: '返回配置', exact: true }).click()
  await page.getByLabel('模拟模型回复').waitFor()
  return { bytes: raw.length, ...display, failedMs, restoreMs }
}

const report = await benchmark(async ({ app, cookie, state, origin }) => {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  state.evaluations = structuredClone(cases)
  const before = structuredClone(state.orders)
  app.use(express.static('dist'))
  app.get('/{*path}', (_, res) => res.sendFile('index.html', { root: 'dist' }))
  const browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || 'chrome',
    args: ['--no-proxy-server'],
  })
  try {
    const page = await browser.newPage({
      baseURL: origin,
      viewport,
      locale: 'zh-CN',
      serviceWorkers: 'block',
    })
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === origin) return route.continue()
      errors.push('Unexpected external request')
      return route.abort()
    })
    const split = cookie.indexOf('=')
    assert.ok(split > 0)
    await page
      .context()
      .addCookies([
        { url: origin, name: cookie.slice(0, split), value: cookie.slice(split + 1), httpOnly: true },
      ])
    await page.goto('/studio#evaluations?tab=sandbox')
    await page.getByLabel('模拟模型回复').fill(model)
    await observe(page)
    const warmup = await measure(page)
    const samples = []
    for (let i = 0; i < rounds; i++) samples.push(await measure(page))
    assert.deepEqual(errors, [])
    assert.deepEqual(state.evaluations, cases)
    assert.deepEqual(state.orders, before)
    assert.equal(state.sessions.length, 0)
    assert.equal(state.tasks.length, 0)
    return {
      mode,
      node: process.version,
      cpu: cpus()[0].model,
      browser: browser.version(),
      viewport,
      cases: cases.length,
      modelChars: model.length,
      rounds,
      warmup,
      samples,
      mount: latency(samples.map((s) => s.mountMs)),
      frame: latency(samples.map((s) => s.frameMs)),
      failuresOnly: latency(samples.map((s) => s.failedMs)),
      restoreAll: latency(samples.map((s) => s.restoreMs)),
    }
  } finally {
    await browser.close()
  }
})
console.log(JSON.stringify(report, null, 2))
