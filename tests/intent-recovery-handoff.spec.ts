import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared.ts'

const order = 'SC20260518'
const original = '请退款 ' + order
const ai = '请撤回退款 ' + order
const objection = '帮我撤回 ' + order + ' 的退款申请'
const followUp = '先等一下，我还在核对订单'
const note = '本机仓库流水，仅供核实'
const button = (el: Page | Locator, name: string) => el.getByRole('button', { name, exact: true })

async function loopback(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('本机服务启动失败')
  return addr.port
}

for (const outcome of ['executed', 'not_executed'] as const)
  test('重启后核实仓库结果，保留核实时的人工异议与后续原话 · ' + outcome, async ({ browser }, info) => {
    test.slow()
    const executed = outcome === 'executed'
    const verdict = executed ? '已执行' : '未执行'
    const tmp = mkdtempSync(join(tmpdir(), 'sc-order-recovery-'))
    const password = randomUUID()
    const listener = createServer()
    const port = await loopback(listener)
    await new Promise<void>((resolve) => listener.close(() => resolve()))
    const baseURL = 'http://127.0.0.1:' + port
    const options = { baseURL, viewport: { width: 320, height: 780 }, locale: 'zh-CN' }
    const admin = await browser.newContext(options)
    const customer = await browser.newContext(options)
    let service: ChildProcess | undefined
    async function start() {
      const child = spawn(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('../server/index.ts', import.meta.url)),
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOME: tmp,
            PORT: String(port),
            SERVICECAT_DATA: tmp,
            SERVICECAT_ADMIN_PASSWORD: password,
            SERVICECAT_DEMOS: '0',
            SERVICECAT_DETECT: '0',
            SERVICECAT_DASHBOARD_URL: '',
          },
          stdio: ['ignore', 'pipe', 'inherit'],
        },
      )
      service = child
      await new Promise<void>((resolve, reject) => {
        child.stdout.on('data', (line) => {
          if (String(line).includes(baseURL)) resolve()
        })
        child.once('error', reject)
        child.once('exit', (code) => reject(Error('启动失败 ' + code)))
      })
    }
    async function stop(signal: 'SIGKILL' | 'SIGTERM') {
      if (!service || service.exitCode !== null || service.signalCode !== null) return
      const wait = once(service, 'exit')
      service.kill(signal)
      const [, killed] = await wait
      if (signal === 'SIGKILL') expect(killed).toBe('SIGKILL')
    }
    const deliveries: string[] = []
    // Accept the entire request and withhold its response until the isolated app stops.
    const warehouse = createServer(async (req, res) => {
      let body = ''
      for await (const part of req) body += part
      deliveries.push(JSON.parse(body).orderId)
      if (deliveries.length > 1) res.writeHead(202).end('{}')
    })
    try {
      await start()
      const post = async (path: string, data: object) =>
        expect((await admin.request.post('/api/' + path, { data })).ok(), path).toBeTruthy()
      const state = async (): Promise<State> => (await admin.request.get('/api/state')).json()
      await post('auth/login', { name: 'admin', password })
      const before = await state()
      const cap = 'warehouse.refund'
      const agent = before.agents.find((a) => a.id === 'mia')!
      await post('capabilities', {
        id: cap,
        name: '仓库退款',
        kind: 'http',
        risk: 'high',
        description: '',
        enabled: true,
        method: 'POST',
        url: 'http://127.0.0.1:' + (await loopback(warehouse)) + '/refund',
        timeoutMs: 60000,
        idempotent: true,
      })
      await post('agents', { ...agent, capabilityIds: [...agent.capabilityIds, cap] })
      await post('rules', { ...before.rules.find((r) => r.type === 'order.refund'), capabilityId: cap })
      const guest = await customer.newPage()
      await guest.goto('/chat')
      await button(guest, '以访客身份咨询').click()
      const replies = guest.locator('.portal-turn.assistant')
      async function send(text: string, human = false) {
        const n = await replies.count()
        await guest.getByLabel('输入消息').fill(text)
        await button(guest, '发送').click()
        await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
        await expect(guest.getByLabel('输入消息')).toHaveValue('')
        await expect(replies).toHaveCount(human ? n : n + 1)
      }
      await send(original)
      await send('请取消订单 ' + order)
      await send('请退款 SC20260519')
      const job = (await state()).tasks.find((t) => t.capabilityId === cap && t.input.orderId === order)!
      const page = await admin.newPage()
      const detail = page.locator('.op-detail')
      const evidence = detail.locator('.withdrawal-note')
      const dialog = page.getByRole('dialog')
      const target = '/studio#executions/' + job.id
      await page.goto(target)
      await button(page.locator('.ad-preview'), '批准执行').click()
      await button(dialog, '确认批准执行').click()
      await expect.poll(() => deliveries).toEqual([order])
      if (!executed) await send(ai)
      await button(guest, '转人工').click()
      await expect(button(guest, '已转人工')).toBeVisible()
      await send(objection, true)
      await send(followUp, true)
      await expect(evidence).toContainText(objection)
      if (!executed) await expect(evidence).toContainText(ai)
      const db = join(tmp, 'studio.sqlite')
      const inode = statSync(db).ino
      await stop('SIGKILL')
      await start()
      expect(statSync(db).ino).toBe(inode)
      await page.reload()
      await guest.reload()
      const review = button(detail, '核实订单结果')
      await expect(review).toBeVisible()
      const opened = await state()
      const live = opened.sessions.find((s) => s.id === job.sessionId)!
      const id = (text: string) => live.messages.find((m) => m.role === 'user' && m.text === text)!.id
      expect(opened.tasks.filter((t) => t.withdrawalChoice?.human).map((t) => t.id)).toEqual([job.id])
      expect(opened.tasks.find((t) => t.id === job.id)).toMatchObject({ status: 'uncertain', attempts: 1 })
      async function jump(label: string, text: string) {
        const control = button(detail, label)
        await control.press('Enter')
        await expect(page).toHaveURL(baseURL + '/studio#sessions/' + job.sessionId + '?message=' + id(text))
        await expect(page.locator('.turn[data-match=true]')).toContainText(text)
        await button(page, '返回审批').press('Enter')
        await expect(page).toHaveURL(baseURL + target)
        await expect(control).toBeFocused()
      }
      await jump('定位原话', original)
      await review.click()
      await expect(dialog).toContainText(objection)
      await dialog.getByRole('radio', { name: verdict, exact: true }).check()
      await dialog.getByLabel('核实依据').fill(note)
      await button(dialog, '确认' + verdict).click()
      await expect(dialog).toBeHidden()
      await expect(guest.locator('.portal-turn[data-outcome=' + outcome + ']')).toContainText(order)
      await expect(detail.locator('.order-reviewed')).toBeVisible()
      const session = await admin.newPage()
      await session.goto('/studio#sessions/' + job.sessionId)
      await expect(session.locator('.session-attention .approve')).toHaveCount(2)
      await button(session, '恢复 AI').click()
      await expect(button(guest, '转人工')).toBeVisible()
      await send('退款 ' + order + ' 处理了吗？')
      await expect(replies.last()).toContainText(verdict)
      await page.reload()
      const final = (await state()).tasks.find((t) => t.id === job.id)!
      expect(final.withdrawalChoice).toBeUndefined()
      expect(final.reconciliation).toMatchObject({
        outcome,
        humanWithdrawal: { messageId: id(objection), latestMessageId: id(followUp) },
      })
      await expect(page.locator('.op-selectable[aria-pressed=true]')).toContainText('核实' + verdict)
      await expect(evidence).toContainText('核实时的客户异议')
      await expect(evidence).toContainText(verdict)
      await expect(evidence).not.toContainText('撤回待确认')
      await evidence.evaluate((n) => n.scrollIntoView({ block: 'center' }))
      await page.screenshot({ path: info.outputPath('resolved.png'), animations: 'disabled' })
      expect(await detail.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
      await jump('定位原话', original)
      await jump('查看人工接待原话', objection)
      await jump('查看核实时的后续消息', followUp)
      if (!executed) await jump('查看发给 AI 的原话', ai)
      await button(page, '外观与语言').click()
      await page.getByRole('radio', { name: 'English', exact: true }).check()
      await button(page, 'Done').click()
      await expect(evidence).toContainText('Customer objection at review')
      await expect(detail.locator('.order-reviewed')).toContainText('The service stopped.')
      expect(await detail.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
      expect(await (await customer.request.get('/api/client/state')).text()).not.toMatch(
        /humanWithdrawal|仅供核实|withdrawalChoice/,
      )
      expect(deliveries).toEqual([order])
    } finally {
      await admin.close()
      await customer.close()
      if (warehouse.listening) {
        warehouse.closeAllConnections()
        warehouse.close()
      }
      await stop('SIGTERM')
      rmSync(tmp, { recursive: true, force: true })
    }
  })
