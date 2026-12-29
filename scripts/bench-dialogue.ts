// A disposable, deterministic browser workload. Time the replay UI only.
// This fixture never invokes a model, a connector or a customer account.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { chromium } from '@playwright/test'
import express from 'express'
import { createApp } from '../server/app.ts'
import { scheduleHistory } from './schedule-history.ts'
import type { Session, EventRecord, Task } from '../shared.ts'
import { latency } from './bench-stats.ts'
import { replaySequence } from '../web/replaySequence.ts'

function history(n: number) {
  const events: EventRecord[] = []
  const updatedAt = Date.now() - 1_000
  const createdAt = updatedAt - n * 10_000
  const session: Session = {
    id: 'dialogue-sample',
    agentId: 'mia',
    channel: 'chat',
    status: 'ended',
    sandbox: true,
    name: '回放样本',
    createdAt,
    updatedAt,
    intents: [],
    messages: [],
  }
  for (let i = 0; i < n; i++) {
    const messageId = 'user-' + i,
      intentId = 'intent-' + i,
      reply = 'answer-' + i
    const type = i % 2 ? 'logistics.query' : 'order.query'
    const at = createdAt + i * 10_000 + 500
    const entities = { orderId: 'SC' + String(20_000_000 + i) }
    session.messages.push(
      {
        id: messageId,
        role: 'user',
        text: (i % 2 ? '查物流 ' : '查订单 ') + entities.orderId,
        createdAt: at,
      },
      {
        id: reply,
        role: 'assistant',
        text: '已查询 ' + entities.orderId,
        turnId: messageId,
        createdAt: at + 220,
      },
    )
    session.intents.push({
      id: intentId,
      type,
      entities,
      messageId,
      revision: 2,
      confidence: 0.91,
      createdAt: at,
      status: 'completed',
      risk: 'low',
    })
    function add(name: string, time: number, data: EventRecord['data']) {
      events.push({
        type: name,
        time,
        id: 'sample-' + events.length,
        traceId: 'trace-' + i,
        intentId,
        sessionId: session.id,
        tenantId: 'default',
        version: 1,
        data,
      })
    }
    add('intent.hypothesis.updated', at - 285, { type, entities, revision: 1 })
    add('message.received', at, { messageId })
    add('intent.recognized', at + 6, { type, entities, revision: 2 })
    add('policy.evaluated', at + 8, {
      flowId: 'check',
      steps: ['识别 · ' + type, '开始识别', '核对订单', '查状态', '反馈查询结果'],
      nodeIds: ['start', 'verify', 'tool', 'reply'],
      branches: [{ nodeId: 'verify', branch: 'yes' }],
      testedSlots: [{ nodeId: 'verify', field: 'orderId' }],
    })
    add('capability.matched', at + 12, { capabilityId: type })
    add('response.generated', at + 220, { messageId: reply })
  }
  return { session, events, tasks: [] as Task[] }
}

// Compare fresh projection with an already open view receiving background
// activity. Both branches see the very same immutable records at each step.
function backgroundUpdates(session: Session, events: EventRecord[], tasks: Task[]) {
  const select = replaySequence()
  const relevant = events.slice(-2999)
  const original = select({ tasks, events: relevant }, session)
  const full: number[] = [],
    incremental: number[] = []
  for (let n = 0; n < 25; n++) {
    const rows = {
      tasks,
      events: [...relevant, { ...events[0], id: 'extra-' + n, sessionId: 'another-session' }],
    }
    const fresh = replaySequence()
    const start = performance.now()
    const baseline = fresh(rows, session)
    const midway = performance.now()
    const current = select(rows, session)
    const end = performance.now()
    assert.equal(current, original)
    assert.equal(current.length, baseline.length)
    if (n > 2) {
      full.push(midway - start)
      incremental.push(end - midway)
    }
  }
  return { freshMs: latency(full), openMs: latency(incremental) }
}

const args = process.argv.slice(2)
const motion = args.includes('--motion')
const nested = args.includes('--nested')
const count = Number(args.find((value) => !value.startsWith('--')) ?? (nested ? 200 : 500))
assert(Number.isSafeInteger(count) && count >= 2 && count <= 500)
const dir = mkdtempSync(join(tmpdir(), 'servicecat-dialogue-bench-'))
delete process.env.SERVICECAT_ADMIN_PASSWORD
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
let server: import('node:http').Server | undefined
let service: Awaited<ReturnType<typeof createApp>> | undefined
try {
  service = await createApp({ dataDir: dir, detect: false })
  const { session, events, tasks } = nested ? scheduleHistory(count) : history(count)
  // Compute the expected count independently from the projector. 25 raw
  // events per compound turn, including one invisible message.received.
  // Older turns retain all but the four capability matches in their receipts.
  const archived = nested ? Math.max(0, count - 3000 / 25) : 0
  const totalSteps = nested ? 24 * count - 4 * archived : 8 * count
  assert.equal(events.length, Math.min(3000, count * (nested ? 25 : 6)))
  service.store.startSession(session)
  if (tasks.length) service.store.state.tasks.unshift(...tasks)
  service.store.state.events.splice(0, service.store.state.events.length, ...events)
  service.app.use(express.static('dist'))
  service.app.get('/{*path}', (_, r) => r.sendFile('index.html', { root: 'dist' }))
  server = service.app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || 'chrome',
    args: ['--no-proxy-server'],
  })
  const page = await browser.newPage({
    baseURL: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    viewport: { width: 1440, height: 900 },
    reducedMotion: motion ? 'no-preference' : 'reduce',
    locale: 'zh-CN',
  })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const login = await page.request.post('/api/auth/login', {
    data: { name: 'admin', password: readFileSync(join(dir, 'admin-password'), 'utf8').trim() },
  })
  assert(login.ok())
  const enter = performance.now()
  await page.goto('/studio#sessions/' + session.id)
  const opener = page.locator('.inspector .is-replay')
  if (nested)
    await page.waitForFunction(
      () =>
        document.querySelector('.inspector .is-replay') &&
        document.querySelector('.transcript .iq-row[data-dispatched="4"]'),
    )
  else await opener.waitFor()
  await page.evaluate(() => document.fonts.ready)
  const entryMs = performance.now() - enter
  const schedules = nested
    ? await page.evaluate(async () => {
        const clicked: number[] = []
        const last = document.querySelectorAll('.transcript .iq-plan')
        const buttons = last[last.length - 1].querySelectorAll<HTMLButtonElement>('.iq-row')
        if (buttons.length !== 4 || buttons[2].dataset.dispatched !== '4') throw Error('Incorrect last turn')
        for (let i = 0; i < 20; i++) {
          const button = buttons[(i + 1) % 4]
          const t = performance.now()
          button.click()
          await new Promise(requestAnimationFrame)
          await new Promise(requestAnimationFrame)
          if (button.getAttribute('aria-pressed') !== 'true') throw Error('Wrong selection')
          clicked.push(performance.now() - t)
        }
        // Separate synchronous work from display cadence. Start each click on
        // a fresh frame. Check the selected row, source and tool after timing.
        const sync: number[] = []
        const terms = ['订单', '修改地址', '物流', '营业时间']
        const row = last[last.length - 1].closest('.turn')!
        const input = row.previousElementSibling!
        const tools = new Set<Element>()
        for (let n = 0; n < 48; n++) {
          const index = (n + 1) % 4
          const button = buttons[index]
          await new Promise(requestAnimationFrame)
          const t = performance.now()
          button.click()
          await Promise.resolve()
          button.getBoundingClientRect()
          if (n >= 8) sync.push(performance.now() - t)
          if (button.getAttribute('aria-pressed') !== 'true') throw Error('Selection did not commit')
          const source = input.querySelector('.dt-source, [data-clue]')
          if (source?.textContent !== terms[index])
            throw Error('Unexpected active term: ' + source?.textContent)
          const linked = row.querySelectorAll('.tool-call button[data-related]')
          if (linked.length !== 1) throw Error('Dispatch link count: ' + linked.length)
          tools.add(linked[0])
        }
        if (
          tools.size !== 4 ||
          document.querySelectorAll('.transcript .tool-call button[data-related]').length !== 1
        )
          throw Error('Task link did not follow the current turn')
        return {
          sync,
          mounted: last.length,
          buttons: document.querySelectorAll('.transcript .iq-row').length,
          elements: document.querySelectorAll('.transcript *').length,
          clicked,
        }
      })
    : undefined
  if (schedules) {
    assert.equal(schedules.mounted, Math.min(count, 3))
    assert.equal(schedules.buttons, 4 * schedules.mounted)
    assert.equal(await page.locator('.transcript .iq-history').count(), count - schedules.mounted)
  }
  const effects = await page.evaluate(
    () =>
      document.documentElement.dataset.signalMotion === 'on' &&
      matchMedia('(prefers-reduced-motion: no-preference) and (forced-colors: none)').matches,
  )
  assert.equal(effects, motion)
  const samples: number[] = [],
    open: number[] = []
  let mounted = 0
  for (let n = 0; n < 3; n++) {
    const duration = await page.evaluate(async () => {
      const before = performance.now()
      document.querySelector<HTMLButtonElement>('.inspector .is-replay')!.click()
      while (!document.querySelector('.dr-index [aria-current]') && performance.now() - before < 10000)
        await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
      return performance.now() - before
    })
    open.push(duration)
    if (nested) {
      assert.match(
        await page.locator('.dr-index [aria-current]').innerText(),
        new RegExp('第 ' + count + ' 轮'),
      )
      await page.getByLabel('从头开始').click()
    }
    const total = await page.locator('.dr-player output').textContent()
    assert.equal(total, '1 / ' + totalSteps)
    mounted = Math.max(mounted, await page.locator('.dr-index button').count())
    const measurements = await page.evaluate(async () => {
      const result: number[] = []
      const next = document.querySelector<HTMLButtonElement>('.dr-player button[aria-label="下一步"]')!
      for (let i = 0; i < 12; i++) {
        const before = performance.now()
        next.click()
        await new Promise(requestAnimationFrame)
        await new Promise(requestAnimationFrame)
        result.push(performance.now() - before)
      }
      return result
    })
    samples.push(...measurements)
    assert.equal(await page.locator('.dr-player output').textContent(), '13 / ' + totalSteps)
    if (totalSteps > 80) assert(mounted <= 37, 'Replay rendered too many offscreen rows')
    // At step 13 the first raw turn has only just dispatched order.query.
    // In a compacted turn we have already observed the independent answer
    // and the approval wait, but neither address nor logistics has run.
    if (nested) {
      const rows = page.locator('.dr-detail .iq-row')
      assert.deepEqual(
        await rows.evaluateAll((xs) => xs.map((x) => [x.dataset.status, x.dataset.dispatched ?? null])),
        archived
          ? [
              ['completed', '1'],
              ['waiting_approval', null],
              ['dependent', null],
              ['completed', '2'],
            ]
          : [
              ['running', '1'],
              ['dependent', null],
              ['dependent', null],
              ['queued', null],
            ],
      )
    }
    const slider = page.locator('.dr-player input[type=range]')
    await slider.press('End')
    assert.equal(await page.locator('.dr-player output').textContent(), totalSteps + ' / ' + totalSteps)
    if (nested)
      assert.deepEqual(
        await page
          .locator('.dr-detail .iq-row')
          .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-dispatched'))),
        ['1', '3', '4', '2'],
      )
    assert.match(
      await page.locator('.dr-index [aria-current]').innerText(),
      new RegExp('第 ' + count + ' 轮'),
    )
    await page.locator('.dr-dialog > div > header button').first().click()
    await page.locator('.dr-dialog').waitFor({ state: 'detached' })
  }
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify({
      browser: browser.version(),
      effects,
      turns: count,
      events: events.length,
      steps: totalSteps,
      ...(schedules && {
        schedule: {
          entryMs: +entryMs.toFixed(2),
          tasks: tasks.length,
          archived,
          mounted: schedules.mounted,
          buttons: schedules.buttons,
          elements: schedules.elements,
          twoFramesAfterSelect: latency(schedules.clicked),
          selectionAndLayout: latency(schedules.sync),
        },
      }),
      mounted,
      openingMs: open.map((v) => +v.toFixed(2)),
      twoFramesAfterStep: latency(samples),
      nodeBackgroundUpdates: backgroundUpdates(session, events, tasks),
    }),
  )
} finally {
  await browser?.close()
  server?.closeAllConnections()
  server?.close()
  service?.close()
  rmSync(dir, { recursive: true, force: true })
}
