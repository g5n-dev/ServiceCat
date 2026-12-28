// npm run build && node --import tsx scripts/bench-regression.ts [samples per size]
// Measure the full browser interaction against an isolated in-process server.
import { chromium } from '@playwright/test'
import assert from 'node:assert/strict'
import express from 'express'
import { benchmark, count } from './bench-local.ts'
import { latency } from './bench-stats.ts'

const n = count(process.argv[2], 30, 'samples')
const result = await benchmark(async ({ app, origin, state, cookie }) => {
  app.use(express.static('dist'))
  app.get('/studio', (_, res) => res.sendFile('index.html', { root: 'dist' }))
  const browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || 'chrome',
    args: ['--no-proxy-server'],
  })
  try {
    const page = await browser.newPage({ baseURL: origin, viewport: { width: 1440, height: 980 } })
    const [name, value] = cookie.split('=')
    await page.context().addCookies([{ name, value, url: origin }])
    await page.route(
      (url) => url.origin !== origin,
      (route) => route.abort(),
    )
    page.setDefaultTimeout(10000)
    const original = structuredClone(state.evaluations)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto('/studio#evaluations?tab=evidence')
    await button('导入数据').first().click()
    const modal = page.getByRole('dialog')
    await modal.getByLabel('评测批次').fill('抽样回归')
    const data = Array.from({ length: 30 }, (_, i) =>
      ['case-' + i, '查订单 SC20260519 的状态' + String.fromCharCode(0x4e00 + i), 'order.query'].join(','),
    )
    await modal.getByLabel('粘贴数据').fill(['sampleId,userText,expectedIntent', ...data].join('\n'))
    await button('预览解析').click()
    await button('确认导入').click()
    await button('转回归用例').click()
    const run = button('沙盒试跑')
    const size = async (items: number) => {
      const times: number[] = []
      for (let i = 0; i <= n; i++) {
        await run.evaluate((el) =>
          el.addEventListener('click', () => performance.mark('rehearsal'), { capture: true, once: true }),
        )
        const response = page.waitForResponse((r) => r.url().endsWith('/evaluations/rehearse'))
        await run.click()
        const reply = await response
        assert.equal(reply.status(), 200)
        assert.equal(reply.request().postDataJSON().rows.length, items)
        await page.locator('.rg-bottom button:enabled').filter({ hasText: '确认加入回归' }).waitFor()
        const elapsed = await page.evaluate(async () => {
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          return performance.measure('ready', 'rehearsal').duration
        })
        assert.ok((await modal.innerText()).includes('沙盒通过 ' + items + ' / ' + items))
        if (i > 0) times.push(elapsed)
      }
      return latency(times)
    }
    const single = await size(1)
    await button('选中前 30 条').click()
    const batch = await size(30)
    assert.deepEqual(state.evaluations, original)
    await button('确认加入回归').click()
    await button('查看本次用例').click()
    await button('只运行本批').click()
    await page.locator('.op-example .tag.green').nth(29).waitFor()
    assert.equal(state.evaluations.length, original.length + 30)
    assert.deepEqual(state.evaluations.slice(0, original.length), original)
    assert.equal(state.tasks.length, 0)
    assert.equal(state.sessions.length, 0)
    return { node: process.version, single, batch, saved: 30, tasks: 0 }
  } finally {
    await browser.close()
  }
})
console.log(JSON.stringify(result))
