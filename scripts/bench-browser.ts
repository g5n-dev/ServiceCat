// Exercise the production bundle against a disposable, loopback-only Studio.
// Arguments: measured rounds per pair, simultaneous customer/agent pairs, optional visible p95 ceiling (ms).
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { accessSync } from 'node:fs'
import { cpus } from 'node:os'
import express from 'express'
import { chromium, type Page } from '@playwright/test'
import type { Session } from '../shared.ts'
import { benchmark, count, unique, verifyOrder } from './bench-local.ts'
import { latency } from './bench-stats.ts'

const rounds = count(process.argv[2], 25, 'rounds')
const pairs = count(process.argv[3], 4, 'pairs')
const ceiling = process.argv[4] === undefined ? undefined : count(process.argv[4], 0, 'p95 limit')
assert.ok(
  process.argv.length <= 5 && pairs <= 8 && rounds <= 200,
  'Expected rounds [1..200], pairs [1..8], optional p95 limit (ms)',
)
accessSync('dist/index.html')
const warmup = 3
const orders = ['SC20260518', 'SC20260519'] as const
const order = (pair: number, i: number) => orders[(pair + i) % 2]
const question = (pair: number, i: number) => '查询订单 ' + order(pair, i)
const inbound = (pair: number, i: number) => '顾客 ' + pair + ' 咨询第 ' + i + ' 轮'
const outbound = (pair: number, i: number) => '坐席 ' + pair + ' 已收到第 ' + i + ' 轮'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const targets = {
  order: '.portal-turn.assistant p',
  toDesk: '.sc-line:not(.outgoing-line) .sc-bubble',
  toCustomer: '.portal-turn.operator p',
}
type Action = keyof typeof targets
type Pair = { customer: Page; desk: Page; index: number; id: string }
type Sample = { visibleMs: number; httpMs: number }

// Arm the receiver before clicking. Time both pages with the same epoch-based
// performance clock. The first frame with the new bubble in view is a proxy
// for display readiness, not a measurement of the physical screen.
async function observe(page: Page, selector: string, expected: string[]) {
  await page.evaluate(
    ({ selector, expected }) => {
      performance.clearMarks('reply')
      const before = Array.from(document.querySelectorAll<HTMLElement>(selector)).at(-1)
      const deadline = performance.now() + 12000
      const observer = {
        frame() {
          const el = Array.from(document.querySelectorAll<HTMLElement>(selector)).at(-1)
          if (
            el &&
            el !== before &&
            expected.every((text) => el.textContent?.includes(text)) &&
            el.checkVisibility()
          ) {
            const box = el.getBoundingClientRect()
            const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
            if (hit && el.contains(hit)) {
              performance.mark('reply')
              return
            }
          }
          if (performance.now() < deadline) requestAnimationFrame(observer.frame)
        },
      }
      requestAnimationFrame(observer.frame)
    },
    { selector, expected },
  )
}

async function measure(pair: Pair, action: Action, i: number): Promise<Sample> {
  const { customer, desk, index, id } = pair
  const from = action === 'toCustomer' ? desk : customer
  const to = action === 'toDesk' ? desk : customer
  const text =
    action === 'order' ? question(index, i) : action === 'toDesk' ? inbound(index, i) : outbound(index, i)
  const expected =
    action === 'order' ? [order(index, i), order(index, i) === orders[0] ? '未发货' : '已发货'] : [text]
  const input = from.getByLabel(from === desk ? '回复客户' : '输入消息', { exact: true })
  await input.fill(text)
  const send = button(from, '发送')
  const path = (from === desk ? '/api' : '/api/client') + '/sessions/' + id + '/messages'
  await Promise.all([
    observe(to, targets[action], expected),
    send.evaluate((el) => {
      performance.clearMarks('send')
      performance.clearResourceTimings()
      el.addEventListener('click', () => performance.mark('send'), { once: true, capture: true })
    }),
  ])
  const [response] = await Promise.all([
    from.waitForResponse((r) => new URL(r.url()).pathname === path && r.request().method() === 'POST'),
    send.click(),
  ])
  assert.equal(response.status(), 200)
  assert.deepEqual(await response.json(), { ok: true })
  const visible = await to.waitForFunction(() => {
    const result = performance.getEntriesByName('reply', 'mark')[0]
    return result && performance.timeOrigin + result.startTime
  })
  const firstFrame = await visible.jsonValue()
  await visible.dispose()
  const request = await from.evaluate((path) => {
    const click = performance.getEntriesByName('send', 'mark')[0]
    const calls = performance.getEntriesByName(
      location.origin + path,
      'resource',
    ) as PerformanceResourceTiming[]
    if (!click || calls.length !== 1 || calls[0].startTime < click.startTime)
      throw Error('Expected one request from this click')
    return {
      start: performance.timeOrigin + click.startTime,
      duration: calls[0].responseEnd - calls[0].startTime,
    }
  }, path)
  const visibleMs = firstFrame - request.start
  assert.ok(visibleMs >= 0 && request.duration >= 0)
  return { visibleMs, httpMs: request.duration }
}

async function phase(clients: Pair[], actions: Action[]) {
  const samples = new Map(actions.map((action) => [action, [] as Sample[]]))
  async function loop(pair: Pair, offset: number, size: number, record: boolean) {
    for (let i = offset; i < offset + size; i++)
      for (const action of actions) {
        const sample = await measure(pair, action, i)
        if (record) samples.get(action)!.push(sample)
      }
  }
  await Promise.all(clients.map((pair) => loop(pair, 0, warmup, false)))
  const start = performance.now()
  await Promise.all(clients.map((pair) => loop(pair, warmup, rounds, true)))
  const elapsedMs = performance.now() - start
  const operations = rounds * pairs * actions.length
  const results = Object.fromEntries(
    actions.map((action) => {
      const rows = samples.get(action)!
      assert.equal(rows.length, rounds * pairs)
      const visible = rows.map((row) => row.visibleMs)
      const http = rows.map((row) => row.httpMs)
      // Only a single conversation has an unambiguous order across the whole run.
      const windows =
        pairs === 1 && rounds >= 50
          ? {
              first25: { visible: latency(visible.slice(0, 25)), http: latency(http.slice(0, 25)) },
              last25: { visible: latency(visible.slice(-25)), http: latency(http.slice(-25)) },
            }
          : undefined
      return [action, { visible: latency(visible), http: latency(http), windows }] as const
    }),
  )
  return {
    operations,
    elapsedMs: Math.round(elapsedMs),
    actionsPerSecond: +((operations * 1000) / elapsedMs).toFixed(2),
    results,
  }
}

const report = await benchmark(async ({ app, post, state, origin }) => {
  app.use(express.static('dist'))
  app.get('/{*path}', (_, res) => res.sendFile('index.html', { root: 'dist' }))
  const browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || 'chrome',
    args: ['--no-proxy-server'],
  })
  const faults: string[] = []
  try {
    const clients: Pair[] = []
    for (let index = 0; index < pairs; index++) {
      const credentials = { name: '计时坐席' + index, password: randomUUID() }
      await post('/auth/users', { ...credentials, role: 'agent' })
      const context = await browser.newContext({
        baseURL: origin,
        locale: 'zh-CN',
        viewport: { width: 1280, height: 800 },
      })
      context.setDefaultTimeout(12000)
      context.on('page', (page) => page.on('pageerror', (e) => faults.push(e.message)))
      const customer = await context.newPage()
      await customer.goto('/chat')
      await button(customer, '以访客身份咨询').click()
      // First send creates the session. Exclude login, creation and initial module load.
      await customer.getByLabel('输入消息').fill(question(index, 1))
      await button(customer, '发送').click()
      await customer.locator('.portal-turn.assistant').first().waitFor()
      const { sessions } = (await (await customer.request.get('/api/client/state')).json()) as {
        sessions: Session[]
      }
      assert.equal(sessions.length, 1)
      const desk = await context.newPage()
      await desk.goto('/studio')
      await desk.getByLabel('账户名', { exact: true }).fill(credentials.name)
      await desk.getByLabel('密码', { exact: true }).fill(credentials.password)
      await button(desk, '登录').click()
      const id = sessions[0].id
      await desk.getByLabel('搜索会话').fill(id)
      await desk.locator('.sc-contact').click()
      await button(desk, '人工接管').waitFor()
      clients.push({ index, customer, desk, id })
    }
    const automatic = await phase(clients, ['order'])
    for (const { customer, desk } of clients) {
      await button(desk, '人工接管').click()
      await desk.getByLabel('回复客户', { exact: true }).waitFor()
      await button(customer, '已转人工').waitFor()
    }
    const human = await phase(clients, ['toDesk', 'toCustomer'])
    const n = warmup + rounds
    assert.equal(state.sessions.length, pairs)
    assert.equal(state.tasks.length, (n + 1) * pairs)
    const tasks = new Map(state.tasks.map((task) => [task.intentId, task]))
    assert.equal(tasks.size, state.tasks.length)
    const sessions = unique(state.sessions, 'session')
    for (const { index, id, customer } of clients) {
      const s = sessions.get(id)!
      assert.equal(s.status, 'human')
      assert.equal(s.messages.length, 2 * (2 * n + 1))
      assert.equal(s.intents.length, n + 1)
      unique(s.messages, 'message')
      for (let i = 0; i <= n; i++) {
        const turn = i === 0 ? 1 : i - 1
        assert.equal(s.messages[2 * i].text, question(index, turn))
        verifyOrder(s, i, tasks.get(s.intents[i].id)!, order(index, turn), i)
      }
      for (let i = 0; i < n; i++) {
        const pos = 2 * (n + 1 + i)
        const [user, agent] = s.messages.slice(pos, pos + 2)
        assert.equal(user.role, 'user')
        assert.equal(user.text, inbound(index, i))
        assert.equal(agent.role, 'operator')
        assert.equal(agent.text, outbound(index, i))
        assert.equal(agent.turnId, user.id)
      }
      const history = await customer.locator('.portal-turn.operator p').allTextContents()
      assert.deepEqual(
        history,
        Array.from({ length: n }, (_, i) => outbound(index, i)),
      )
    }
    assert.deepEqual(faults, [])
    return {
      node: process.version,
      cpu: cpus()[0].model,
      browser: browser.version(),
      rounds,
      pairs,
      warmup,
      automatic,
      human,
      verified: {
        sessions: pairs,
        tasks: state.tasks.length,
        messages: state.sessions.reduce((sum, s) => sum + s.messages.length, 0),
      },
    }
  } finally {
    await browser.close()
  }
})
console.log(JSON.stringify(report, null, 2))
if (ceiling !== undefined) {
  for (const { results } of [report.automatic, report.human])
    for (const [key, times] of Object.entries(results))
      assert.ok(times.visible.p95Ms <= ceiling, key + ' visible p95 above ' + ceiling + ' ms')
}
