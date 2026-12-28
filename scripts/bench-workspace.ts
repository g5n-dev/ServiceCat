// Local, read-only composer comparison. The optional argument is a second
// trusted production bundle. Only the browser assets differ between runs.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { accessSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { chromium, type Page } from '@playwright/test'
import express from 'express'
import { createApp } from '../server/app.ts'
import type { Session } from '../shared.ts'
import { latency } from './bench-stats.ts'

const sessions = 300,
  messages = 60,
  warmup = 10,
  samples = 60,
  rounds = 3
function fixture(agentId: string, i: number, now: number): Session {
  const updatedAt = now - i * 1000
  const createdAt = updatedAt - (messages - 1) * 1000
  return {
    id: 'bench-' + i,
    name: '模拟客户 ' + i,
    agentId,
    createdAt,
    updatedAt,
    channel: 'chat',
    status: 'human',
    intents: [],
    messages: Array.from({ length: messages }, (_, j) => ({
      id: 'message-' + i + '-' + j,
      createdAt: createdAt + j * 1000,
      role: j % 2 ? 'operator' : 'user',
      text: (j % 2 ? '我来核对订单进度。' : '查一下今天的订单。') + ' ' + i + '-' + j,
    })),
  }
}

async function measure(page: Page, root: string) {
  const files = new Set<string>()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (/^\/assets\/[\w.-]+\.(js|css)$/.test(path)) files.add(path)
    if (request.method() !== 'GET' && path.includes('/sessions/')) errors.push('Unexpected write ' + path)
  })
  await page.goto('/studio#sessions/bench-0')
  const field = page.locator('.composer textarea')
  await field.waitFor()
  assert.equal(await page.locator('.session-item').count(), sessions)
  await field.focus()
  // Bypass React's value tracker just as a native edit would. Time only the
  // input event, React's synchronous update and a forced layout. First input
  // (including draft badge creation), frame scheduling and paint are excluded.
  const times = await field.evaluate(
    async (el: HTMLTextAreaElement, { warmup, samples }) => {
      await document.fonts.ready
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      const times: number[] = []
      for (let i = 0; i < warmup + samples; i++) {
        await new Promise(requestAnimationFrame)
        const value = el.value + '文'
        const t = performance.now()
        set.call(el, value)
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: '文', inputType: 'insertText' }))
        await Promise.resolve()
        el.getBoundingClientRect()
        times.push(performance.now() - t)
        if (!el.isConnected || el.value !== value) throw Error('Draft input was not preserved')
      }
      return times.slice(warmup)
    },
    { warmup, samples },
  )
  assert.equal(await field.inputValue(), '文'.repeat(warmup + samples))
  assert.equal(await page.locator('.session-item .session-draft').count(), 1)
  assert.deepEqual(errors, [])
  assert.ok(files.size > 0)
  const gzipBytes = [...files].reduce((sum, file) => sum + gzipSync(readFileSync(join(root, file))).length, 0)
  return { times, gzipBytes }
}

const builds = [resolve('dist'), ...process.argv.slice(2).map((path) => resolve(path))].map((root, i) => {
  accessSync(join(root, 'index.html'))
  return {
    label: i ? 'baseline' : 'current',
    root,
    serve: express.static(root),
    times: [] as number[],
    gzipBytes: 0,
  }
})
assert.ok(builds.length <= 2, 'Usage: npm run bench:workspace -- [baseline-dist]')
const dataDir = mkdtempSync(join(tmpdir(), 'sc-composer-'))
delete process.env.SERVICECAT_ADMIN_PASSWORD
const service = await createApp({ dataDir, detect: false, demos: false })
const { state } = service.store
const now = Date.now()
for (let i = 0; i < sessions; i++) state.sessions.push(fixture(state.agents[0].id, i, now))
let build = builds[0]
service.app.use((req, res, next) => build.serve(req, res, next))
service.app.get('/studio', (_, res) => res.sendFile('index.html', { root: build.root }))
const server = service.app.listen(0, '127.0.0.1')
try {
  await once(server, 'listening')
  const baseURL = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || 'chrome',
    args: ['--no-proxy-server'],
  })
  try {
    for (let i = 0; i < rounds; i++) {
      for (build of i % 2 ? [...builds].reverse() : builds) {
        const page = await browser.newPage({
          baseURL,
          locale: 'zh-CN',
          viewport: { width: 1440, height: 900 },
          reducedMotion: 'reduce',
        })
        try {
          const login = await page.request.post('/api/auth/login', {
            data: { name: 'admin', password: readFileSync(join(dataDir, 'admin-password'), 'utf8').trim() },
          })
          assert.ok(login.ok())
          const result = await measure(page, build.root)
          build.times.push(...result.times)
          build.gzipBytes = Math.max(build.gzipBytes, result.gzipBytes)
        } finally {
          await page.close()
        }
      }
    }
    const results = builds.map(({ label, times, gzipBytes }) => ({
      label,
      input: latency(times),
      routeJsCssGzipBytes: gzipBytes,
    }))
    console.log(
      JSON.stringify(
        { chrome: browser.version(), sessions, messages, warmup, samples, rounds, results },
        null,
        2,
      ),
    )
  } finally {
    await browser.close()
  }
} finally {
  server.closeAllConnections()
  server.close()
  service.close()
  rmSync(dataDir, { recursive: true, force: true })
}
