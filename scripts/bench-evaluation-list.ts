// Run from a directory containing a trusted local Studio build in ./dist.
// tsx scripts/bench-evaluation-list.ts [rounds=3] [paged|baseline]
// Both modes exercise the real localhost API. Mode only changes the DOM assertions.
import assert from 'node:assert/strict'
import { accessSync } from 'node:fs'
import { cpus } from 'node:os'
import { chromium, type Page } from '@playwright/test'
import express from 'express'
import type { Evaluation } from '../shared.ts'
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
const cases = Array.from({ length: 1000 }, (_, i) => ({
  id: 'large-' + (i + 1),
  agentId: 'mia',
  expected: i % 10 === 9 ? 'order.query' : 'unknown',
  text: '第' + (i + 1) + '项 你喜欢什么颜色',
}))

type Stage = 'open' | 'find' | 'clear' | 'run'
// Time from the hash change, actual input event or click to two animation
// frames after the expected rows appear. This is a paint opportunity.
async function stage(page: Page, action: Stage) {
  const n = action === 'find' ? 1 : action === 'run' ? 100 : cases.length
  const target = {
    action,
    rows: mode === 'paged' ? Math.min(n, 20) : n,
    first: cases[action === 'find' ? 999 : action === 'run' ? 9 : 0].text,
  }
  await page.evaluate(({ action, rows, first }) => {
    performance.clearMarks()
    const observer = new MutationObserver(() => {
      if (!performance.getEntriesByName('start').length) return
      const list = document.querySelector('.op-tests')
      if (
        list?.querySelector('.op-example .op-stack strong')?.textContent !== first ||
        list.querySelectorAll('.op-example:not(.op-labels)').length !== rows ||
        (action === 'run' && !location.hash.endsWith('tab=fail'))
      )
        return
      performance.mark('mounted')
      observer.disconnect()
      requestAnimationFrame(() => requestAnimationFrame(() => performance.mark('frame')))
    })
    observer.observe(document.querySelector('main')!, { childList: true, subtree: true, characterData: true })
    if (action === 'open') {
      performance.mark('start')
      location.hash = 'evaluations'
    } else {
      const element = document.querySelector(
        action === 'run' ? '.op-actions .btn.primary' : '.op-tests input[type=search]',
      )!
      element.addEventListener(action === 'run' ? 'click' : 'input', () => performance.mark('start'), {
        once: true,
        capture: true,
      })
    }
  }, target)
  if (action === 'find' || action === 'clear')
    await page.getByLabel('搜索语句或意图').fill(action === 'find' ? '第1000项' : '')
  if (action === 'run') await page.getByRole('button', { name: '运行全部测试', exact: true }).click()
  await page.waitForFunction(() => performance.getEntriesByName('frame').length === 1)
  return page.evaluate(() => {
    const list = document.querySelector('.op-tests')!
    const start = performance.getEntriesByName('start')[0].startTime
    return {
      mountMs: performance.getEntriesByName('mounted')[0].startTime - start,
      frameMs: performance.getEntriesByName('frame')[0].startTime - start,
      rows: list.querySelectorAll('.op-example:not(.op-labels)').length,
      strip: list.querySelectorAll('.op-strip i').length,
      elements: list.querySelectorAll('*').length,
    }
  })
}

async function measure(page: Page) {
  const open = await stage(page, 'open')
  const find = await stage(page, 'find')
  const clear = await stage(page, 'clear')
  const pending = page.waitForResponse(path)
  const run = await stage(page, 'run')
  const response = await pending
  assert.equal(response.status(), 200)
  const { evaluationVersion, ...scope } = response.request().postDataJSON()
  assert.deepEqual(scope, {})
  if (evaluationVersion !== undefined)
    assert.ok(typeof evaluationVersion === 'string' && evaluationVersion.length > 0)
  const raw = await response.body()
  const rows: Evaluation[] = JSON.parse(raw.toString())
  assert.equal(rows.length, cases.length)
  rows.forEach((row, i) => {
    assert.equal(row.id, cases[i].id)
    assert.equal(row.actual, 'unknown')
    assert.equal(row.passed, cases[i].expected === 'unknown')
    assert.ok(row.at)
  })
  return { open, find, clear, run, bytes: raw.length }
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
    await page.goto('/studio#evaluations?tab=idle')
    await page.getByLabel('搜索语句或意图').waitFor()
    const warmup = await measure(page)
    const samples = []
    for (let i = 0; i < rounds; i++) samples.push(await measure(page))
    assert.deepEqual(errors, [])
    assert.equal(state.evaluations.filter((row) => row.passed).length, 900)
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
      rounds,
      warmup,
      samples,
      open: latency(samples.map((s) => s.open.frameMs)),
      find: latency(samples.map((s) => s.find.frameMs)),
      clear: latency(samples.map((s) => s.clear.frameMs)),
      run: latency(samples.map((s) => s.run.frameMs)),
    }
  } finally {
    await browser.close()
  }
})
console.log(JSON.stringify(report, null, 2))
