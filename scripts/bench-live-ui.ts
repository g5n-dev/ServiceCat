// npm run build
// PW_CHANNEL=chromium npx tsx scripts/bench-live-ui.ts [--baseline-dist <prior build>] [--runs 3]
// Count actual DOM access on two live views. A scrollHeight read may be
// served from cache. This is not a count of forced layouts or a latency test.
import assert from 'node:assert/strict'
import { accessSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium, type Page } from '@playwright/test'
import express from 'express'
import type { Session, State } from '../shared.ts'
import { benchmark, count } from './bench-local.ts'

const { values } = parseArgs({
  options: {
    'baseline-dist': { type: 'string' },
    dist: { type: 'string', default: 'dist' },
    runs: { type: 'string' },
  },
})
const runs = count(values.runs, 3, 'runs')
assert.ok(runs <= 20)
const viewport = { width: 1368, height: 874 }
const frames = 60
const historyLength = 26

async function trial(page: Page, view: 'sessions' | 'voice') {
  // Only modify this page's disposable in-memory snapshot. The service
  // stores no synthetic conversations and no model or playback is requested.
  await page.addInitScript((length) => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener('snapshot', (event) => {
          const state: State = JSON.parse(event.data)
          const now = Date.now()
          const session: Session = {
            id: 'scroll-benchmark',
            name: '实时演示',
            channel: 'voice',
            agentId: 'mia',
            status: 'active',
            intents: [],
            createdAt: now,
            updatedAt: now,
            messages: Array.from({ length }, (_, i) => ({
              id: 'm-' + i,
              text: '历史消息 ' + i,
              role: i % 2 ? 'assistant' : 'user',
              createdAt: now - length * 1000 + i * 1000,
            })),
          }
          session.messages.push({
            id: 'stream',
            text: '流式回复',
            role: 'assistant',
            createdAt: now,
            streaming: true,
          })
          state.sessions.unshift(session)
          Object.defineProperty(event, 'data', { value: JSON.stringify(state) })
          window.addEventListener('bench-token', (token) => {
            const data = JSON.stringify([
              { sessionId: session.id, messageId: 'stream', text: (token as CustomEvent<string>).detail },
            ])
            this.dispatchEvent(new MessageEvent('tokens', { data }))
          })
        })
      }
    }
  }, historyLength)
  await page.goto('/studio#' + view + '/scroll-benchmark')
  const log = page.locator(view === 'voice' ? '.captions' : '.transcript')
  await log.getByText('流式回复', { exact: true }).waitFor()
  await page.evaluate(() => document.fonts.ready.then(() => {}))
  await page.waitForTimeout(500)
  const result = await log.evaluate(async (el, total) => {
    const height = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')!.get!
    const top = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!
    let reads = 0,
      writes = 0
    Object.defineProperty(el, 'scrollHeight', {
      get() {
        reads++
        return height.call(this)
      },
    })
    Object.defineProperty(el, 'scrollTop', {
      get() {
        return top.get!.call(this)
      },
      set(n) {
        writes++
        top.set!.call(this, n)
      },
    })
    let metrics = { reads: 0, writes: 0, distance: 0 }
    // Wait for each React commit and a subsequent frame. A large burst in
    // one browser task could otherwise collapse into a single DOM update.
    for (let i = 1; i <= total + 1; i++) {
      const text = i <= total ? '字幕' + '正'.repeat(i) + '。' : '继续更新'.repeat(32)
      window.dispatchEvent(new CustomEvent('bench-token', { detail: text }))
      let n = 0
      while (!el.textContent?.includes(text)) {
        if (++n > 120) throw Error('Missing visible token')
        await new Promise(requestAnimationFrame)
      }
      await new Promise(requestAnimationFrame)
      if (i === total) {
        await new Promise(requestAnimationFrame)
        metrics = { reads, writes, distance: height.call(el) - el.clientHeight - el.scrollTop }
        el.scrollTop = 100
        await new Promise(requestAnimationFrame)
        await new Promise(requestAnimationFrame)
      }
    }
    await new Promise(requestAnimationFrame)
    return { ...metrics, afterUserScroll: el.scrollTop }
  }, frames)
  assert.ok(Math.abs(result.distance) < 2, view + ' stopped following the live message')
  return { view, ...result }
}

const channel = process.env.PW_CHANNEL || 'chromium'
const browser = await chromium.launch({ channel, args: ['--no-proxy-server'] })
async function measure(dist: string) {
  accessSync(resolve(dist, 'index.html'))
  return benchmark(async ({ app, origin, cookie }) => {
    app.use(express.static(dist))
    app.get('/studio', (_req, res) => res.sendFile(resolve(dist, 'index.html')))
    const context = await browser.newContext({
      baseURL: origin,
      viewport,
      locale: 'zh-CN',
      reducedMotion: 'no-preference',
    })
    try {
      const [name, value] = cookie.split('=')
      await context.addCookies([{ name, value, url: origin }])
      const trials = []
      for (let run = 1; run <= runs; run++)
        for (const view of ['voice', 'sessions'] as const) {
          const page = await context.newPage()
          try {
            trials.push({ run, ...(await trial(page, view)) })
          } finally {
            await page.close()
          }
        }
      return trials
    } finally {
      await context.close()
    }
  })
}
try {
  const before = values['baseline-dist'] ? await measure(values['baseline-dist']) : undefined
  const after = await measure(values.dist)
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        channel,
        viewport,
        historyLength,
        frames,
        manualScrollTop: 100,
        runs,
        before,
        after,
      },
      null,
      2,
    ),
  )
  for (const trial of after) {
    assert.ok(Math.abs(trial.afterUserScroll - 100) < 2, trial.view + ' lost reading position')
    assert.ok(trial.writes < frames / 2 && trial.reads < frames / 2, trial.view + ' excessive scroll work')
  }
} finally {
  await browser.close()
}
