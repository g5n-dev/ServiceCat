import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, expect, type Page, type Locator } from '@playwright/test'
import express from 'express'
import { createWorkspace } from '../server/app.ts'
import { library } from '../server/knowledge.ts'
import { withdrawalEvidence } from '../web/requestEvidence.ts'
import type { State } from '../shared.ts'

const order = 'SC20260518'
const sibling = 'SC20260519'
const question = '撤回上一笔退款'
const reply = '我说的就是 ' + order
const refusal = '请撤回退款 ' + order
const button = (el: Page | Locator, name: string) => el.getByRole('button', { name, exact: true })
const fits = async (el: Locator) =>
  expect(await el.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)

async function loopback(http: ReturnType<typeof createServer>) {
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const addr = http.address()
  if (!addr || typeof addr === 'string') throw Error('本机服务启动失败')
  return 'http://127.0.0.1:' + addr.port
}

for (const mode of ['direct', 'history', 'clarify', 'reconcile'] as const)
  test('人工接待中的客户撤回只提示当事任务 · ' + mode, async ({ page }, info) => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-handoff-review-'))
    const shared = library(dir, 'platform')
    const app = createWorkspace({ dataDir: dir, shared })
    app.app.use(express.static('dist'))
    app.app.get(['/studio', '/chat'], (_req, res) => res.sendFile(resolve('dist/index.html')))
    const http = createServer(app.app)
    const deliveries: string[] = []
    const warehouse = createServer(async (req, res) => {
      let raw = ''
      for await (const part of req) raw += part
      deliveries.push(JSON.parse(raw).orderId)
      res.writeHead(202, { 'content-type': 'application/json' }).end('{}')
    })
    const guest = await page.context().newPage()
    try {
      const base = await loopback(http)
      const api = base + '/api'
      const password =
        process.env.SERVICECAT_ADMIN_PASSWORD || readFileSync(join(dir, 'admin-password'), 'utf8').trim()
      const post = async (path: string, data: object) =>
        expect((await page.request.post(api + path, { data })).ok(), path).toBeTruthy()
      await post('/auth/login', { name: 'admin', password })
      const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
      if (mode === 'reconcile') {
        const cap = 'warehouse.refund'
        const before = await state()
        const agent = before.agents.find((a) => a.id === 'mia')!
        await post('/capabilities', {
          id: cap,
          name: '仓库退款',
          kind: 'http',
          risk: 'high',
          description: '',
          enabled: true,
          method: 'POST',
          url: (await loopback(warehouse)) + '/refund',
          timeoutMs: 30000,
          idempotent: true,
        })
        await post('/agents', { ...agent, capabilityIds: [...agent.capabilityIds, cap] })
        await post('/rules', { ...before.rules.find((r) => r.type === 'order.refund'), capabilityId: cap })
      }
      await guest.goto(base + '/chat')
      await button(guest, '以访客身份咨询').click()
      async function send(text: string, human = false) {
        const replies = guest.locator('.portal-turn.assistant')
        const n = await replies.count()
        await guest.getByLabel('输入消息').fill(text)
        await button(guest, '发送').click()
        await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
        await expect(replies).toHaveCount(human ? n : n + 1)
        await expect(guest.getByLabel('输入消息')).toHaveValue('')
      }
      await send('请退款 ' + order)
      await send('请退款 ' + sibling)
      if (mode === 'direct') await send('请取消订单 ' + order)
      const session = app.store.state.sessions[0]
      if (mode === 'history' || mode === 'clarify') await send(question)
      if (mode === 'history') {
        // Reconstruct the old, unrecognized turn only. The live server owns
        // all projections, transitions and version checks.
        delete session.messages.find((m) => m.text === question)!.caseInfo!.orderClarification!.sourceId
        session.messages.push({ role: 'user', text: reply, id: 'old-answer', createdAt: Date.now() })
        session.intents.push({
          ...session.intents.at(-1)!,
          id: 'old-miss',
          messageId: 'old-answer',
          type: 'unknown',
          status: 'unknown',
        })
        app.store.save(true)
      }
      const job = (await state()).tasks.find(
        (t) => t.input.orderId === order && t.capabilityId.endsWith('.refund'),
      )!
      const current = async () => (await state()).tasks.find((t) => t.id === job.id)!
      const jobApi = api + '/tasks/' + job.id
      const link = base + '/studio#executions/' + job.id
      await page.setViewportSize({ width: 320, height: 780 })
      await page.goto(link)
      const panel = page.locator('.ad-preview')
      const detail = page.locator('.op-detail')
      const dialog = page.getByRole('dialog')
      const note = detail.locator('.withdrawal-note').first()
      const confirm = button(dialog, mode === 'clarify' ? '确认取消任务' : '确认批准执行')
      const reconcile = button(detail, '核实订单结果')
      const executed = button(dialog, '确认已执行')
      const field = dialog.getByLabel('核实依据')
      const radio = dialog.getByRole('radio', { name: '已执行', exact: true })
      const shot = (key: string) =>
        page.screenshot({ path: info.outputPath(key + '.png'), animations: 'disabled' })
      await button(panel, mode === 'clarify' ? '取消任务' : '批准执行').click()
      if (mode === 'history') await dialog.getByRole('checkbox').check()
      await expect(confirm).toBeEnabled()
      if (mode === 'reconcile') {
        await confirm.click()
        await reconcile.click()
        await radio.check()
        await field.fill('过期核实')
        await expect(executed).toBeEnabled()
        expect(deliveries).toEqual([order])
      }
      await button(guest, '转人工').click()
      await expect(button(guest, '已转人工')).toBeVisible()
      const text = mode === 'clarify' ? order : refusal
      await send(text, true)
      await expect(dialog.locator('.withdrawal-note')).toContainText(text)
      await expect(dialog).toContainText('人工接待')
      await expect(mode === 'reconcile' ? executed : confirm).toBeDisabled()
      await fits(dialog)
      await shot('stale')
      const snapshot = await state()
      const live = snapshot.sessions[0]
      const target = live.messages.findLast((m) => m.text === text)!
      const row = snapshot.tasks.find((t) => t.id === job.id)!
      const version = row.withdrawalChoiceVersion
      expect(version).toBeTruthy()
      expect(row).toMatchObject({
        status: mode === 'reconcile' ? 'uncertain' : 'waiting_approval',
        withdrawalChoice: { human: true, messageId: target.id, at: target.createdAt },
      })
      expect(live.intents.some((i) => i.messageId === target.id)).toBeFalsy()
      expect(snapshot.tasks.filter((t) => t.withdrawalChoice).map((t) => t.id)).toEqual([job.id])
      expect(JSON.stringify(await (await guest.request.get(base + '/api/client/state')).json())).not.toMatch(
        /withdrawalChoice|humanOnly|retainedWithdrawal/,
      )
      if (mode === 'reconcile') {
        await expect(dialog).toContainText('操作已提交，撤回未确认')
        await expect(dialog).not.toContainText('此任务已取消')
        await expect(field).toBeDisabled()
        await button(dialog, '取消').click()
      } else {
        await expect(dialog).toContainText('本次确认已失效')
        await button(dialog, '返回').click()
      }
      const jump = async (label: string, id: string, words: string, related = true) => {
        const control = button(note, label)
        await control.press('Enter')
        await expect(page).toHaveURL(base + '/studio#sessions/' + live.id + '?message=' + id)
        await expect(page.locator('.turn[data-match=true]')).toContainText(words)
        const bar = page.locator('.session-attention')
        await expect(bar.locator('.approve')).toHaveCount(related ? 1 : 0)
        if (related) {
          await expect(bar).toContainText(order)
          await fits(bar)
        }
        await shot(label)
        await button(page, '返回审批').press('Enter')
        await expect(page).toHaveURL(link)
        await expect(control).toBeFocused()
      }
      await jump('查看人工接待原话', target.id, text)
      if (mode === 'reconcile') {
        await reconcile.click()
        await expect(radio).not.toBeChecked()
        await expect(field).toHaveValue('')
        await radio.check()
        await field.fill('业务流水已复核')
        const res = page.waitForResponse(jobApi + '/reconcile')
        await executed.click()
        const sent = await res
        expect(sent.ok()).toBeTruthy()
        expect(sent.request().postDataJSON()).toMatchObject({
          withdrawalChoiceId: version,
          note: '业务流水已复核',
          orderId: order,
        })
        await expect(dialog).toBeHidden()
        await expect(guest.locator('.portal-turn[data-outcome=executed]')).toContainText(order)
        await expect(guest.locator('.portal-stream')).not.toContainText('业务流水已复核')
        expect(deliveries).toEqual([order])
      } else if (mode === 'history') {
        const source = live.messages.find((m) => m.text === question)!
        expect(row.withdrawalChoice?.previous).toMatchObject({
          messageId: source.id,
          answer: { messageId: 'old-answer' },
        })
        await jump('查看补号原话', 'old-answer', reply)
        await jump('查看澄清原话', source.id, question)
        await page.reload()
        await expect(note).toContainText(reply)
        await button(page, '外观与语言').click()
        await page.getByRole('radio', { name: 'English', exact: true }).check()
        await button(page, 'Done').click()
        await expect(button(note, 'View message to staff')).toBeVisible()
        await fits(note)
        await note.evaluate((el) => el.scrollIntoView({ block: 'center' }))
        await shot('history-en')
        await button(panel, 'Approve').click()
        const submit = button(dialog, 'Confirm approval')
        await expect(submit).toBeDisabled()
        await expect(dialog).toContainText('staff chat')
        await expect(dialog).toContainText(reply)
        await fits(dialog)
        await dialog.getByRole('checkbox').check()
        const res = page.waitForResponse(jobApi + '/approve')
        await submit.click()
        const sent = await res
        expect(sent.request().postDataJSON()).toEqual({ withdrawalChoiceId: version })
        expect(sent.ok()).toBeTruthy()
        await expect(dialog).toBeHidden()
      } else {
        if (mode === 'direct') {
          // Forged or missing provenance must never change which message opens.
          const bad = structuredClone(live)
          bad.messages.find((m) => m.id === target.id)!.role = 'operator'
          expect(withdrawalEvidence(row, bad).current).toBeUndefined()
          const duplicate = { ...live, messages: [...live.messages, target] }
          expect(withdrawalEvidence(row, duplicate).current).toBeUndefined()
          await button(panel, '取消任务').click()
          const old = button(dialog, '确认取消任务')
          await expect(old).toBeEnabled()
          const later = '这笔退款先保留，不要撤回了'
          await send(later, true)
          await expect(old).toBeDisabled()
          await expect(dialog).toContainText('客户随后又发了消息')
          await button(dialog, '返回').click()
          expect((await current()).withdrawalChoiceVersion).not.toBe(version)
          await jump('查看后续消息', (await state()).sessions[0].messages.at(-1)!.id, later, false)
          await send(refusal, true)
          await expect(button(note, '查看后续消息')).toHaveCount(0)
          await jump('查看人工接待原话', (await state()).sessions[0].messages.at(-1)!.id, refusal)
        } else await jump('查看澄清原话', live.messages.find((m) => m.text === question)!.id, question)
        await button(panel, '取消任务').click()
        const last = (await current()).withdrawalChoiceVersion
        const res = page.waitForResponse(jobApi + '/cancel')
        await button(dialog, '确认取消任务').click()
        const sent = await res
        expect(sent.request().postDataJSON()).toEqual({ withdrawalChoiceId: last })
        expect(sent.ok()).toBeTruthy()
        await expect(dialog).toBeHidden()
      }
      const approved = mode === 'history' || mode === 'reconcile'
      await expect.poll(async () => (await current()).status).toBe(approved ? 'completed' : 'cancelled')
      const jobs = (await state()).tasks
      expect(jobs).toHaveLength(mode === 'direct' ? 3 : 2)
      for (const t of jobs) {
        expect(t.withdrawalChoice).toBeUndefined()
        if (t.id !== job.id) expect(t).toMatchObject({ status: 'waiting_approval', attempts: 0 })
        else expect(t.attempts).toBe(approved ? 1 : 0)
      }
    } finally {
      await guest.close()
      http.closeAllConnections()
      http.close()
      if (warehouse.listening) {
        warehouse.closeAllConnections()
        warehouse.close()
      }
      app.close()
      shared.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
