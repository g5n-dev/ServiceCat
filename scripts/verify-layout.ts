import { chromium } from '@playwright/test'
import express from 'express'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { createApp } from '../server/app.ts'

// Exercise the real production bundle with the fixture tenant. Each shell
// uses its own scroll area; the root document should not scroll.
const menus: Record<string, string> = {
  overview: '',
  billing: '',
  sessions: 'active human ended compare',
  voice: 'phone avatar interruptions devices',
  executions: 'approval live issues done cancelled',
  agents: 'enabled disabled',
  planners: 'config trial runs',
  models: 'chat asr tts audio connect',
  knowledge: 'platform integration search ontology',
  intents: 'order human knowledge logistics',
  flow: '',
  cards: '',
  capabilities: 'builtin http mcp a2a',
  policies: 'avatar release',
  quality: 'policy ab cases metrics challenges annotations training automation scripts phrase.waiting',
  simulator: 'phone avatar voice',
  evaluations: 'fail pass idle evidence race leaderboard',
  insights: 'discovery',
  trace: 'voice system',
  deployment: 'history',
  tenants: '',
  settings: 'accounts workspace audit',
}
const routes = Object.entries(menus).flatMap(([key, tabs]) => [
  key,
  ...tabs
    .split(' ')
    .filter(Boolean)
    .map((tab) => key + '?tab=' + tab),
])
routes.push('trace?view=apm')
const dataDir = mkdtempSync(join(tmpdir(), 'servicecat-layout-'))
delete process.env.SERVICECAT_ADMIN_PASSWORD
const service = await createApp({ dataDir, detect: false })
service.app.use(express.static('dist'))
service.app.get('/{*path}', (_, res) => res.sendFile('index.html', { root: 'dist' }))
const server = service.app.listen(0, '127.0.0.1')
await once(server, 'listening')
const browser = await chromium.launch({
  args: ['--no-proxy-server'],
  channel: process.env.PW_CHANNEL || 'chrome',
})
try {
  const page = await browser.newPage({
    baseURL: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    locale: 'zh-CN',
    reducedMotion: 'reduce',
  })
  const failures: string[] = []
  let fields = 0
  page.on('pageerror', (e) => failures.push(e.message))
  const login = await page.request.post('/api/auth/login', {
    data: { name: 'admin', password: readFileSync(join(dataDir, 'admin-password'), 'utf8').trim() },
  })
  if (!login.ok()) throw Error('Test login failed')
  // Window, top/bottom margin, side padding and heading gap in CSS pixels.
  const windows = [
    [1440, 900, 28, 32, 20],
    [1366, 640, 20, 24, 16],
    [1024, 768, 20, 24, 16],
    [390, 700, 16, 14, 14],
    [320, 568, 16, 14, 14],
    [720, 320, 12, 14, 12],
  ]
  const locales = ['zh-CN', 'en']
  for (const locale of locales) {
    if (locale === 'en') {
      await page.evaluate(() => {
        for (const k of Object.keys(localStorage)) {
          if (k.startsWith('servicecat.preferences.v1:'))
            localStorage.setItem(k, JSON.stringify({ language: 'en', mode: 'dark', skin: 'violet' }))
        }
      })
      await page.reload()
    }
    for (const [w, h, edge, side, headGap] of windows) {
      await page.setViewportSize({ width: w, height: h })
      const gaps = new Set<string>()
      let sheets = 0
      for (const route of routes) {
        const [key, query] = route.split('?')
        const sub = new URLSearchParams(query).get('tab') ?? ''
        await page.goto('/studio#' + route)
        await page
          .locator('.content[data-page="' + key + '"][data-tab="' + sub + '"] > :not(.splash)')
          .first()
          .waitFor({ timeout: 6000 })
        if (route === 'voice?tab=devices') await page.locator('.sd-setup').waitFor({ timeout: 6000 })
        if (route === 'evaluations?tab=leaderboard')
          await page.locator('.lb-table').waitFor({ timeout: 6000 })
        if (route === 'trace?view=apm') await page.locator('.apm-view').waitFor({ timeout: 6000 })
        if ((key === 'quality' && !sub) || sub === 'automation')
          await page.locator('.ps-page,.qa-page .qa-layout').first().waitFor()
        // Reduced motion still runs a 1 ms entrance animation. Two animation
        // frames can sample its initial 8 px offset before the compositor starts.
        await page.waitForFunction(() =>
          [...document.querySelectorAll('.content > *, .content > .page > *')].every((el) =>
            el
              .getAnimations()
              .every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity),
          ),
        )
        const metrics = await page.evaluate(
          async ({ locale, edge, side, headGap }) => {
            await document.fonts.ready
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            const main = document.querySelector<HTMLElement>('.content')!,
              bar = document.querySelector<HTMLElement>('.topbar')!
            const root = main.firstElementChild as HTMLElement
            const sheet = root.classList.contains('page')
            const selected = document.querySelector<HTMLElement>('.sidebar .navlink.selected')
            const nav = selected?.closest<HTMLElement>('nav,footer')
            const active = nav?.querySelector<HTMLElement>('.subnav [aria-current="page"]') || selected
            const rect = (e: Element) => e.getBoundingClientRect()
            const n = (v: number) => Math.round(v)
            const fail: string[] = []
            const check = (key: string, amt: number) => {
              if (amt > 1) fail.push(key + ' ' + n(amt) + 'px')
            }
            check('document width', document.documentElement.scrollWidth - innerWidth)
            check('document height', document.documentElement.scrollHeight - innerHeight)
            check('bar width', bar.scrollWidth - bar.clientWidth)
            check('bar bottom', Math.abs(rect(main).top - rect(bar).bottom))
            check('main bottom', Math.abs(innerHeight - rect(main).bottom))
            check('content height', Math.abs(rect(main).height - rect(root).height))
            check('content width', root.scrollWidth - root.clientWidth)
            check('content top', Math.abs(rect(main).top - rect(root).top))
            if (document.documentElement.lang !== locale) fail.push('wrong language')
            if (innerWidth > 960 && (!selected || !nav || !active)) fail.push('missing active menu')
            if (active && nav && innerWidth > 960)
              check(
                'hidden active menu',
                Math.max(rect(nav).top - rect(active).top, rect(active).bottom - rect(nav).bottom),
              )
            const group = active?.closest('.branch.expanded')
            if (group && nav && innerWidth > 960 && rect(group).height <= rect(nav).height - 32) {
              check(
                'hidden submenu',
                Math.max(rect(nav).top - rect(group).top, rect(group).bottom - rect(nav).bottom),
              )
            }
            for (const el of root.querySelectorAll<HTMLElement>(
              '.voice-stage header, .voice-controls, .voice-footer form, .cd-save, .composer .send',
            )) {
              if (!el.offsetHeight) continue
              const box = rect(el)
              check(
                el.className + ' beyond viewport',
                Math.max(
                  rect(main).top - box.top,
                  box.bottom - rect(main).bottom,
                  rect(main).left - box.left,
                  box.right - rect(main).right,
                ),
              )
            }
            const controls = [
              ...root.querySelectorAll<HTMLElement>(
                'select,input[type="date"],input[type="datetime-local"],input[type="time"]',
              ),
            ].filter((el) => el.offsetWidth && el.offsetHeight)
            for (const control of controls) {
              const bounds = rect(control)
              const label =
                control.getAttribute('aria-label') ||
                control.closest('label')?.firstChild?.textContent?.trim().slice(0, 24) ||
                control.tagName
              check('short control ' + label, 30 - bounds.height)
              check('narrow control ' + label, 64 - bounds.width)
              check(
                'control outside page ' + label,
                Math.max(rect(root).left - bounds.left, bounds.right - rect(root).right),
              )
              if (
                control instanceof HTMLSelectElement &&
                control.selectedOptions[0] &&
                control.options.length > 1
              ) {
                const style = getComputedStyle(control)
                const ctx = document.createElement('canvas').getContext('2d')!
                ctx.font = style.font
                const content = control.selectedOptions[0].textContent!.trim()
                const visible =
                  bounds.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 18
                check('clipped selector ' + label, Math.min(ctx.measureText(content).width, 48) - visible)
              }
            }
            const head = root.querySelector<HTMLElement>(':scope>.page-head')
            let gap = ''
            if (sheet && !head) fail.push('missing title')
            if (sheet && head) {
              root.scrollTop = 0
              const title = head.querySelector('h1') || head
              const padTop = n(rect(title).top - rect(root).top)
              const padLeft = n(rect(title).left - rect(root).left)
              const next = [...root.children].find((el) => el !== head && rect(el).height > 0)
              const separation = next ? n(rect(next).top - rect(head).bottom) : 0
              const last = [...root.children]
                .reverse()
                .find((el) => rect(el).height > 0 && getComputedStyle(el).position !== 'fixed')
              root.scrollTop = root.scrollHeight
              const bottom = last ? n(rect(root).bottom - rect(last).bottom) : 0
              gap = [padTop, padLeft, separation, root.scrollTop ? bottom : 'auto'].join('/')
              check('top', Math.abs(padTop - edge))
              check('left', Math.abs(padLeft - side))
              check('title gap', Math.abs(separation - headGap))
              if (root.scrollTop) check('bottom', Math.abs(bottom - edge))
              check('bottom clipping', -bottom)
              const size = getComputedStyle(root)
              check('missing bottom gap', parseFloat(size.paddingBottom) - bottom)
              check('header width', head.scrollWidth - head.clientWidth)
              root.scrollTop = 0
            }
            return { fail, gap, sheet, controls: controls.length }
          },
          { locale, edge, side, headGap },
        )
        fields += metrics.controls
        if (metrics.sheet) sheets++
        if (metrics.gap) gaps.add(metrics.gap)
        if (process.argv.includes('--details')) console.log(w, route, metrics.gap)
        if (metrics.fail.length)
          failures.push(locale + ' ' + w + 'x' + h + ' ' + route + ' ' + metrics.fail.join(', '))
      }
      console.log(
        locale,
        w + 'x' + h,
        routes.length,
        'screens,',
        sheets,
        'standard, gaps top/left/head/bottom',
        Array.from(gaps).join(' '),
      )
    }
  }
  console.log('visible select and date controls', fields)
  console.log('checked', routes.length * windows.length * locales.length, 'failures', failures.length)
  for (const f of failures) console.error(f)
  if (failures.length) process.exitCode = 1
} finally {
  await browser.close()
  server.closeAllConnections()
  server.close()
  service.close()
  rmSync(dataDir, { recursive: true, force: true })
}
