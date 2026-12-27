// Run from a directory containing a trusted local Studio build in ./dist.
// tsx scripts/bench-evaluation-report.ts [rounds=3] [gzip|identity|baseline] [download Mbps]
// Use the old bundle in baseline mode. Identity disables opt-in gzip on the new bundle.
import assert from 'node:assert/strict'
import { accessSync } from 'node:fs'
import { cpus } from 'node:os'
import { chromium, type Page } from '@playwright/test'
import express from 'express'
import type { SandboxEvaluation } from '../sandbox.ts'
import { benchmark, count } from './bench-local.ts'
import { latency } from './bench-stats.ts'

const rounds = count(process.argv[2], 3, 'rounds')
const mode = process.argv[3] || 'gzip'
const mbps = process.argv[4] === undefined ? undefined : count(process.argv[4], 0, 'download Mbps')
assert.ok(
  process.argv.length <= 5 &&
    rounds <= 20 &&
    ['baseline', 'identity', 'gzip'].includes(mode) &&
    (mbps === undefined || (mbps >= 5 && mbps <= 1000)),
  'Expected rounds [1..20], mode [baseline|identity|gzip], optional download Mbps [5..1000]',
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

// Chromium reports encoded and decoded byte counts via Resource Timing.
// The legacy Response.json() hides its internal parser. For both clients,
// report the interval from responseEnd until decoded JS values are available.
// In the streaming client, additionally measure the synchronous JSON.parse.
async function observe(page: Page) {
  await page.evaluate((path) => {
    const original = Response.prototype.json
    const parse = JSON.parse
    const watcher = new MutationObserver(() => {
      if (
        !document.querySelector('.sandbox-evaluation article') ||
        !performance.getEntriesByName('decoded').length
      )
        return
      performance.mark('mounted')
      watcher.disconnect()
      requestAnimationFrame(() => requestAnimationFrame(() => performance.mark('frame')))
    })
    Response.prototype.json = async function () {
      const data = await original.call(this)
      if (this.url === location.origin + path && this.ok) performance.mark('decoded')
      return data
    }
    JSON.parse = (text, reviver) => {
      if (typeof text !== 'string' || text.length < 8_000_000 || !text.startsWith('['))
        return parse(text, reviver)
      performance.mark('parse-start')
      const data = parse(text, reviver)
      performance.mark('decoded')
      return data
    }
    window.addEventListener('measure-report', () => {
      performance.clearMarks()
      performance.clearResourceTimings()
      watcher.observe(document.querySelector('.sandbox-evaluation')!, { childList: true, subtree: true })
      document
        .querySelector('.sandbox-evaluation .foot button')!
        .addEventListener('click', () => performance.mark('click'), { once: true, capture: true })
    })
  }, path)
}

async function measure(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event('measure-report')))
  const pending = page.waitForResponse(path)
  await page.getByRole('button', { name: '运行沙盒评估', exact: true }).click()
  const response = await pending
  assert.equal(response.status(), 200)
  assert.deepEqual(response.request().postDataJSON(), { sandbox: { tools: {}, model } })
  await page.waitForFunction(() => performance.getEntriesByName('frame').length === 1)
  const stats = await page.evaluate((path) => {
    const entries = performance.getEntriesByName(
      location.origin + path,
      'resource',
    ) as PerformanceResourceTiming[]
    if (entries.length !== 1) throw Error('Expected exactly one report request')
    const wire = entries[0]
    const root = document.querySelector('.sandbox-evaluation')!
    const ready = performance.getEntriesByName('decoded')[0].startTime
    const parseStart = performance.getEntriesByName('parse-start')[0]?.startTime
    const frame = performance.getEntriesByName('frame')[0].startTime
    return {
      encodedBytes: wire.encodedBodySize,
      decodedBytes: wire.decodedBodySize,
      transferBytes: wire.transferSize,
      toHeadersMs: wire.responseStart - wire.startTime,
      downloadMs: wire.responseEnd - wire.responseStart,
      decodeTailMs: ready - wire.responseEnd,
      parseMs: parseStart === undefined ? null : ready - parseStart,
      mountMs: performance.getEntriesByName('mounted')[0].startTime - ready,
      renderMs: frame - ready,
      clickToFrameMs: frame - performance.getEntriesByName('click')[0].startTime,
      articles: root.querySelectorAll('article').length,
      elements: root.querySelectorAll('*').length,
    }
  }, path)
  assert.equal(stats.articles, 20)
  const headers = response.headers()
  const gzip = headers['content-encoding'] === 'gzip'
  assert.equal(gzip, mode === 'gzip')
  const raw = await response.body()
  assert.ok(raw.length >= 8_000_000 && raw.length <= 8 * 1024 * 1024)
  assert.equal(raw.length, stats.decodedBytes)
  assert.equal(Number(headers['content-length']), stats.encodedBytes)
  if (mode !== 'baseline') assert.equal(Number(headers['x-servicecat-report-bytes']), raw.length)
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
  return stats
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
      const request = route.request()
      if (request.url() === origin + path && mode === 'identity') {
        const headers = request.headers()
        delete headers['x-servicecat-report-encoding']
        return route.continue({ headers })
      }
      if (new URL(request.url()).origin === origin) return route.continue()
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
    // Apply the download limit only after the bundle and local fixture load.
    // Keep latency and upload unchanged to isolate the effect of body size.
    if (mbps) {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: (mbps * 1_000_000) / 8,
        uploadThroughput: -1,
      })
    }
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
      downloadMbps: mbps,
      node: process.version,
      cpu: cpus()[0].model,
      browser: browser.version(),
      viewport,
      cases: cases.length,
      modelChars: model.length,
      rounds,
      warmup,
      samples,
      toHeaders: latency(samples.map((s) => s.toHeadersMs)),
      download: latency(samples.map((s) => s.downloadMs)),
      decodeTail: latency(samples.map((s) => s.decodeTailMs)),
      parse: samples.every((s) => s.parseMs !== null) ? latency(samples.map((s) => s.parseMs!)) : null,
      mount: latency(samples.map((s) => s.mountMs)),
      render: latency(samples.map((s) => s.renderMs)),
      clickToFrame: latency(samples.map((s) => s.clickToFrameMs)),
    }
  } finally {
    await browser.close()
  }
})
console.log(JSON.stringify(report, null, 2))
