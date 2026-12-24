// Run two trusted production bundles against one temporary Studio. No remote
// accounts, persistent data or provider calls. Alternate order to reduce drift.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import express from 'express'
import { chromium, type Browser, type Page } from '@playwright/test'
import { benchmark, count, type Fixture } from './bench-local.ts'
import { latency } from './bench-stats.ts'

const base = process.argv[2]
assert(base, 'Usage: npx tsx scripts/bench-interactions.ts <baseline-dist> [pairs]')
const pairs = count(process.argv[3], 4, 'pairs')
assert.ok(pairs <= 20)
const viewport = { width: 1440, height: 900 }
const targets = [
  ['quality?tab=training', 'main .ta-page textarea'],
  ['evaluations', 'main .op-tools input'],
  ['knowledge?tab=ontology', 'main .ks-star'],
] as const

async function search(page: Page) {
  await page.keyboard.press('Control+k')
  await page.locator('.command input').waitFor()
  await page.waitForTimeout(300)
  const sample = await page.evaluate(async () => {
    const input = document.querySelector<HTMLInputElement>('.command input')!
    const change = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    const durations: number[] = []
    let first = '',
      rows = 0
    const queries = [
      '训',
      '训练',
      '训练标',
      '训练标注',
      '评估',
      '语音',
      '知识',
      '会话',
      '知识星图',
      '能力中心',
    ]
    for (let i = 0; i < queries.length * 6; i++) {
      await new Promise(requestAnimationFrame)
      const t = performance.now()
      change.call(input, queries[i % queries.length])
      input.dispatchEvent(new InputEvent('input', { bubbles: true }))
      // React handles this discrete event in a microtask. Include layout of
      // the results, but not network time, paint or a synthetic typing delay.
      await Promise.resolve()
      const result = document.querySelector<HTMLElement>('.command .navlink')
      if (!result || result.getBoundingClientRect().height <= 0) throw Error('no result')
      const ms = performance.now() - t
      if (i >= queries.length) durations.push(ms)
      if (i % queries.length === 3) {
        first = result.innerText
        if (!first.includes('训练标注')) throw Error('unexpected result for exact query')
        rows++
      }
    }
    return { durations, rows }
  })
  assert.equal(sample.rows, 6)
  await page.keyboard.press('Escape')
  await page.locator('.command').waitFor({ state: 'detached' })
  return sample.durations
}

async function navigate(page: Page) {
  return page.evaluate(async (paths) => {
    const ms: number[] = []
    for (let step = 0; step < paths.length * 6; step++) {
      const [hash, selector] = paths[step % paths.length]
      await new Promise(requestAnimationFrame)
      const t = performance.now()
      location.hash = hash
      // First candidate animation frame in which the destination is
      // rendered and hit-testable. This is not a physical display timestamp.
      for (;;) {
        await new Promise(requestAnimationFrame)
        const target = document.querySelector<HTMLElement>(selector)
        if (target) {
          const box = target.getBoundingClientRect()
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          if (hit && target.contains(hit)) break
        }
        if (performance.now() - t > 5000) throw Error('destination unavailable ' + hash)
      }
      if (step >= paths.length) ms.push(performance.now() - t)
      await new Promise((r) => setTimeout(r, 360))
    }
    return ms
  }, targets)
}

type Version = 'before' | 'after'
async function sample(browser: Browser, { origin, cookie }: Fixture, name: Version) {
  const page = await browser.newPage({
    baseURL: origin,
    viewport,
    locale: 'zh-CN',
    reducedMotion: 'no-preference',
  })
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))
  try {
    const eq = cookie.indexOf('=')
    await page.context().addCookies([
      { url: origin, name: cookie.slice(0, eq), value: cookie.slice(eq + 1) },
      { url: origin, name: 'sc_bench', value: name },
    ])
    await page.goto('/studio#overview')
    await page.locator('.topbar').waitFor()
    await page.evaluate(() => document.fonts.ready)
    const routeMs = await navigate(page)
    const queryMs = await search(page)
    assert.deepEqual(errors, [])
    return { name, routeMs, queryMs }
  } finally {
    await page.close()
  }
}

const results = await benchmark(async (fixture) => {
  const builds = { before: resolve(base), after: resolve('dist') }
  const bundles = Object.fromEntries(
    Object.entries(builds).map(([key, path]) => {
      const html = readFileSync(resolve(path, 'index.html'), 'utf8')
      const measure = (file: string) => {
        const bytes = readFileSync(resolve(path, 'assets', file))
        return { file, bytes: bytes.length, gzipBytes: gzipSync(bytes, { level: 9 }).length }
      }
      const assets = Array.from(html.matchAll(/"\/assets\/(index-[\w-]+\.(?:css|js))"/g), ([, file]) =>
        measure(file),
      )
      const english = readdirSync(resolve(path, 'assets'))
        .filter((file) => /^english-[\w-]+\.js$/.test(file))
        .map(measure)
      assert.ok(assets.some((a) => a.file.endsWith('.js')) && assets.some((a) => a.file.endsWith('.css')))
      return [key, { indexSha256: createHash('sha256').update(html).digest('hex'), assets, english }]
    }),
  )
  const serve = { before: express.static(builds.before), after: express.static(builds.after) }
  fixture.app.use((req, res, next) => {
    const variant = req.headers.cookie?.includes('sc_bench=before') ? 'before' : 'after'
    if (req.path === '/studio') return res.sendFile(resolve(builds[variant], 'index.html'))
    serve[variant](req, res, next)
  })
  const browser = await chromium.launch({
    channel: process.env.PW_CHANNEL ?? 'chromium',
    args: ['--no-proxy-server'],
  })
  try {
    const trials: Awaited<ReturnType<typeof sample>>[] = []
    const order = ['before', 'after'] as const
    for (let i = 0; i < pairs; i++) {
      for (const name of i % 2 === 0 ? order : [...order].reverse()) {
        const trial = await sample(browser, fixture, name)
        console.error(name, latency(trial.routeMs), latency(trial.queryMs))
        trials.push(trial)
      }
    }
    const summary = order.map((name) => {
      const matching = trials.filter((v) => v.name === name)
      return {
        name,
        route: latency(matching.flatMap((v) => v.routeMs)),
        byDestination: targets.map(([path], index) => ({
          path,
          ...latency(matching.flatMap((v) => v.routeMs.filter((_, i) => i % targets.length === index))),
        })),
        query: latency(matching.flatMap((v) => v.queryMs)),
      }
    })
    return { browser: browser.version(), node: process.version, viewport, pairs, bundles, summary, trials }
  } finally {
    await browser.close()
  }
})
console.log(JSON.stringify(results, (_, value) => (typeof value === 'number' ? +value.toFixed(3) : value), 2))

// Flag large shifts for investigation. A sub-frame difference isn't evidence
// of equivalence or an improvement. Keep even failing samples in the report.
const [original, updated] = results.summary
for (const metric of ['p50Ms', 'p95Ms'] as const) {
  assert.ok(updated.route[metric] - original.route[metric] < 1000 / 60, 'route drift >= 1 frame: ' + metric)
  assert.ok(updated.query[metric] - original.query[metric] <= 1, 'query drift > 1 ms: ' + metric)
}
