import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { createServer } from 'node:http'
import express from 'express'
import { createWorkspace } from '../server/app.ts'
import { library } from '../server/knowledge.ts'
import { withdrawalAnswerMessage } from '../web/requestEvidence.ts'
import type { State } from '../shared.ts'

const order = 'SC20260518'
const other = 'SC20260519'
const question = '撤回上一笔退款'
const reply = '我说的就是 ' + order
const button = (el: Page | Locator, name: string) => el.getByRole('button', { name, exact: true })
const fits = async (el: Locator) =>
  expect(await el.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)

for (const mode of ['retain', 'withdraw', 'approve'] as const)
  test('旧对话漏识别补号，核实问答并仅处理对应一笔 · ' + mode, async ({ page }, info: TestInfo) => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-order-history-'))
    const shared = library(dir, 'platform')
    const app = createWorkspace({ dataDir: dir, shared })
    app.app.use(express.static('dist'))
    app.app.get(['/studio', '/chat'], (_req, res) => res.sendFile(resolve('dist/index.html')))
    const http = createServer(app.app)
    const guest = await page.context().newPage()
    try {
      http.listen(0, '127.0.0.1')
      await once(http, 'listening')
      const address = http.address()
      if (!address || typeof address === 'string') throw Error('本机工作台启动失败')
      const base = 'http://127.0.0.1:' + address.port
      const password =
        process.env.SERVICECAT_ADMIN_PASSWORD || readFileSync(join(dir, 'admin-password'), 'utf8').trim()
      expect(
        (await page.request.post(base + '/api/auth/login', { data: { name: 'admin', password } })).ok(),
      ).toBeTruthy()
      const state = async (): Promise<State> => (await page.request.get(base + '/api/state')).json()
      await guest.goto(base + '/chat')
      await button(guest, '以访客身份咨询').click()
      const replies = guest.locator('.portal-turn.assistant')
      async function send(text: string) {
        const n = await replies.count()
        await guest.getByLabel('输入消息').fill(text)
        await button(guest, '发送').click()
        await expect(replies).toHaveCount(n + 1)
        return replies.last()
      }
      await send('请退款 ' + order)
      await send('请退款 ' + other)
      await expect(await send(question)).toContainText('完整订单号')
      // Reconstruct only the journal entry written by the old planner. The
      // server derives its own candidate, evidence links, versions and SSE.
      const session = app.store.state.sessions[0]
      const source = session.messages.find((m) => m.text === question)!
      delete source.caseInfo!.orderClarification!.sourceId
      const id = 'legacy-answer'
      session.messages.push({ id, role: 'user', text: reply, createdAt: Date.now() })
      session.intents.push({
        ...session.intents.at(-1)!,
        id: 'legacy-unknown',
        messageId: id,
        type: 'unknown',
        status: 'unknown',
      })
      app.store.save(true)
      const snapshot = await state()
      const rows = snapshot.tasks
      const job = rows.find((t) => t.input.orderId === order)!
      const version = job.withdrawalChoiceVersion
      expect(job.withdrawalChoice).toMatchObject({
        unrecognized: true,
        messageId: source.id,
        answer: { messageId: id },
      })
      expect(rows.find((t) => t.input.orderId === other)?.withdrawalChoice).toBeUndefined()
      if (mode === 'retain') {
        // A damaged staff snapshot must not produce a jump to a different
        // order, a duplicate message, or a reply with no unknown record.
        const live = snapshot.sessions.find((s) => s.id === job.sessionId)!
        expect(withdrawalAnswerMessage(job, live)?.text).toBe(reply)
        const changed = structuredClone(live)
        changed.messages.find((m) => m.id === id)!.text = '我说的就是 ' + other
        expect(withdrawalAnswerMessage(job, changed)).toBeUndefined()
        const duplicate = structuredClone(live)
        duplicate.messages.push(duplicate.messages.find((m) => m.id === id)!)
        expect(withdrawalAnswerMessage(job, duplicate)).toBeUndefined()
        const missing = structuredClone(live)
        missing.intents = missing.intents.filter((i) => i.messageId !== id)
        expect(withdrawalAnswerMessage(job, missing)).toBeUndefined()
      }
      const link = base + '/studio#executions/' + job.id
      await page.setViewportSize({ width: 320, height: 780 })
      await page.goto(link)
      const note = page.locator('.op-detail .withdrawal-note')
      const preview = page.locator('.ad-preview')
      const dialog = page.getByRole('dialog')
      await expect(note).toContainText(reply)
      await fits(note)
      if (mode === 'retain') {
        for (const [action, text, target] of [
          ['查看补号原话', reply, id],
          ['查看澄清原话', question, source.id],
        ]) {
          const jump = button(note, action)
          await jump.press('Enter')
          await expect(page).toHaveURL(base + '/studio#sessions/' + session.id + '?message=' + target)
          await expect(page.locator('.turn[data-match=true]')).toContainText(text)
          const bar = page.locator('.session-attention')
          await expect(bar.locator('.approve')).toHaveCount(1)
          await fits(bar)
          await page.screenshot({
            path: info.outputPath(target === id ? 'answer.png' : 'clarification.png'),
            animations: 'disabled',
          })
          await button(page, '返回审批').press('Enter')
          await expect(page).toHaveURL(link)
          await expect(jump).toBeFocused()
        }
        await page.reload()
        await expect(note).toContainText(reply)
      }
      if (mode === 'approve') {
        await button(page, '外观与语言').click()
        await page.getByRole('radio', { name: 'English', exact: true }).check()
        await button(page, 'Done').click()
        await expect(button(note, 'View order reply')).toBeVisible()
        const selected = page.locator('.op-jobs[aria-pressed="true"]')
        await selected.evaluate((el) => el.scrollIntoView({ block: 'center' }))
        await page.screenshot({ path: info.outputPath('list-en.png'), animations: 'disabled' })
        await fits(selected.locator('.tag'))
        await button(preview, 'Approve').click()
      } else await button(preview, '批准执行').click()
      const submit = button(dialog, mode === 'approve' ? 'Confirm approval' : '确认批准执行')
      await expect(dialog).toContainText(reply)
      await expect(submit).toBeDisabled()
      await fits(dialog)
      await page.screenshot({ path: info.outputPath('review-' + mode + '.png'), animations: 'disabled' })
      await dialog.getByRole('checkbox').check()
      await expect(submit).toBeEnabled()
      if (mode === 'approve') {
        const res = page.waitForResponse(base + '/api/tasks/' + job.id + '/approve')
        await submit.click()
        const r = await res
        expect(r.ok()).toBeTruthy()
        expect(r.request().postDataJSON()).toEqual({ withdrawalChoiceId: version })
        await expect(dialog).toBeHidden()
      } else {
        const action = mode === 'retain' ? '我不撤了' : '撤回退款 ' + order
        await expect(await send(action)).toContainText(mode === 'retain' ? '保留原申请' : '撤回')
        await expect(submit).toBeDisabled()
        await expect(dialog).not.toContainText(reply)
        await expect(dialog).toContainText(mode === 'retain' ? '本次确认已失效' : '当前操作已失效')
        await page.screenshot({
          path: info.outputPath('invalidated-' + mode + '.png'),
          animations: 'disabled',
        })
        await button(dialog, '返回').click()
        await expect(button(note, '查看补号原话')).toHaveCount(0)
        if (mode === 'retain') {
          await button(preview, '批准执行').click()
          await expect(submit).toBeEnabled()
          await expect(dialog.getByRole('checkbox')).toHaveCount(0)
        } else {
          await button(note, '查看撤回原话').click()
          await expect(page.locator('.turn[data-match=true]')).toContainText(action)
        }
      }
      const jobs = (await state()).tasks
      expect(jobs).toHaveLength(2)
      expect(jobs.find((t) => t.id === job.id)).toMatchObject({
        status: mode === 'retain' ? 'waiting_approval' : mode === 'withdraw' ? 'cancelled' : 'completed',
        attempts: mode === 'approve' ? 1 : 0,
      })
      expect(jobs.find((t) => t.input.orderId === other)).toMatchObject({
        status: 'waiting_approval',
        attempts: 0,
      })
    } finally {
      await guest.close()
      http.closeAllConnections()
      http.close()
      app.close()
      shared.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
