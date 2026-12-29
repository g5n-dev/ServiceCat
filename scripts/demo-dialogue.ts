// Launch the actual workbench on a private loopback port. Neither an existing
// ServiceCat server nor the operator's browser profile is opened or modified.
import { chromium, expect, type Browser } from '@playwright/test'
import express from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { checkDialoguePriority } from './check-dialogue-priority.ts'
import { createApp } from '../server/app.ts'
import { prepareDialogue, prepareSchedule, partialRequest, speechFirst } from './dialogue-sample.ts'

const checking = process.argv.includes('--check')
const autoplay = process.argv.includes('--play')
const nested = process.argv.includes('--nested')
const dir = mkdtempSync(join(tmpdir(), 'servicecat-dialogue-demo-'))
const password = randomUUID()
process.env.SERVICECAT_ADMIN_PASSWORD = password
let service: Awaited<ReturnType<typeof createApp>> | undefined
let server: import('node:http').Server | undefined
let browser: Browser | undefined
let stop!: () => void
const stopped = new Promise<void>((done) => {
  stop = done
})
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, stop)
try {
  service = await createApp({ dataDir: dir, detect: false, demos: false })
  service.app.use(express.static('dist'))
  service.app.get('/studio', (_req, res) => res.sendFile(resolve('dist/index.html')))
  server = service.app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const bound = server.address()
  if (!bound || typeof bound === 'string') throw new Error('Cannot find the temporary ServiceCat port')
  browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || 'chrome',
    headless: checking,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: ['--no-proxy-server', '--window-size=1440,988'],
  })
  const page = await browser.newPage({
    baseURL: 'http://127.0.0.1:' + bound.port,
    locale: 'zh-CN',
    viewport: checking ? { width: 1440, height: 900 } : null,
  })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.once('close', stop)
  browser.once('disconnected', stop)
  const login = await page.request.post('/api/auth/login', { data: { name: 'admin', password } })
  expect(login.ok()).toBeTruthy()
  async function ordinary() {
    const { id, say, state, product } = await prepareDialogue(page.request, '')
    await say('SC20260518')
    await say('改到杭州市西湖区文三路 88 号')
    await say('查订单 SC20260518', true)
    await delay(650)
    const final = '帮我查一下' + product + ' SC20260519 的物流'
    await say(final, true)
    await delay(450)
    await say(final)
    await say('嗯')
    await page.goto('/studio#sessions/' + id)
    await expect(page.locator('.composer textarea')).toBeVisible()
    const before = (await state()).tasks
    expect(before.map((task) => task.status).sort()).toEqual(['completed', 'waiting_approval'])
    return { state, product, before }
  }
  async function compound() {
    // Everything here, including the review, runs against a fresh local seed.
    const { say, state, url, post } = await prepareSchedule(page.request, '')
    await say(partialRequest, true)
    await delay(540)
    await say(speechFirst, true)
    await delay(500)
    await say(speechFirst)
    await page.goto(url)
    const plan = page.locator('.transcript .iq-plan')
    await expect(plan.locator('[data-rank="3"]')).toHaveAttribute('data-status', 'dependent')
    if (autoplay || checking) {
      const job = (await state()).tasks.find((j) => j.capabilityId === 'order.address')!
      expect(job.status).toEqual('waiting_approval')
      await post('/tasks/' + job.id + '/approve', {})
      await expect(plan.locator('[data-rank="3"]')).toHaveAttribute('data-dispatched', '4')
    }
    return { state, product: '', before: (await state()).tasks }
  }
  const { state, product, before } = await (nested ? compound() : ordinary())
  const replay = page.locator('.dr-dialog')
  if (autoplay || checking) {
    const opener = page.locator(nested ? '.transcript .iq-replay' : '.inspector .is-replay')
    if (!nested && !(await opener.isVisible())) await page.locator('.ins-toggle').click()
    await opener.click()
    if (autoplay) {
      const position = replay.locator('.dr-player output')
      await expect(position).toBeVisible()
      const previous = await position.innerText()
      await replay.locator('.dr-play').click()
      if (checking) {
        await expect(position).not.toHaveText(previous)
        await replay.getByLabel('暂停回放').click()
      }
    }
  }
  if (checking && nested) {
    const plan = replay.locator('.iq-plan')
    await replay.getByLabel('从头开始').click()
    await expect(replay.locator('.is-candidate')).toHaveCount(2)
    const index = replay.locator('.dr-index button')
    await index.filter({ hasText: '候选变化' }).first().click()
    await expect(replay.locator('.is-candidate')).toHaveCount(4)
    await index.filter({ hasText: '等待审批' }).first().click()
    await expect(plan.locator('[data-rank="3"]')).toHaveAttribute('data-status', 'dependent')
    await expect(plan.locator('[data-rank="2"]')).not.toHaveAttribute('data-dispatched', /.+/)
    await index.last().click()
    const ranks = () =>
      plan.locator('.iq-row').evaluateAll((rows) => rows.map((r) => Number(r.getAttribute('data-rank'))))
    await expect.poll(ranks).toEqual([1, 2, 3, 4])
    await plan.getByRole('button', { name: '按原话' }).click()
    await expect.poll(ranks).toEqual([4, 1, 2, 3])
    await plan.getByRole('button', { name: '按分派' }).click()
    await expect.poll(ranks).toEqual([1, 4, 2, 3])
    await expect(plan.locator('[data-dispatched]')).toHaveCount(4)
    expect((await state()).tasks).toEqual(before)
    await checkDialoguePriority(page, state)
    expect(errors).toEqual([])
    console.log('多意图示例通过 · 两项预判扩展为四项，三级依赖，调序后仅新会话改变分派，历史回放保持原顺序')
  } else if (checking) {
    await replay.getByRole('button', { name: '在回放中查找' }).click()
    await replay.getByRole('searchbox').fill('预判变化')
    await expect(replay.locator('.dr-find output')).toHaveText('1 / 1')
    await expect(replay.locator('.is-slots s')).toHaveText('SC20260518')
    await replay.getByRole('button', { name: '关闭查找' }).click()
    await replay.locator('.dr-review').click()
    await replay.locator('.dr-facts button').filter({ hasText: '条件分支' }).click()
    await expect(replay.locator('.ig-wheel[data-tested="orderId"]')).toContainText('SC20260519')
    await replay.locator('.dr-words .dt-entity').filter({ hasText: product }).click()
    await page.getByRole('dialog', { name: '实体详情' }).getByText('查看星图').click()
    await expect(page.locator('.ks-body aside h2')).toHaveText(product)
    expect((await state()).tasks).toEqual(before)
    expect(errors).toEqual([])
    console.log('示例通过 · 改址待审批、物流已完成、预判更正、条件分支和产品星图')
  } else {
    console.log(
      (autoplay
        ? '正在回放示例。可暂停或选择任意步骤。'
        : nested
          ? '已打开独立示例。可选择意图、切换顺序，或在「查看任务」中审批改址。'
          : '已打开独立示例工作区。点「意图与槽位回放」，或直接模拟客户输入。') +
        '关闭示例窗口或按 Ctrl+C 后清理临时数据。',
    )
    await stopped
  }
} finally {
  await browser?.close().catch(() => {})
  server?.closeAllConnections()
  server?.close()
  service?.close()
  rmSync(dir, { recursive: true, force: true })
}
