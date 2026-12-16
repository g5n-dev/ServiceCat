import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import express from 'express'
import type { Mission } from '../challenges.ts'
import type { DeliveryDraft, DeliveryState } from '../missionDelivery.ts'
import { createWorkspace } from '../server/app.ts'
import { tenantCredentials } from '../server/auth.ts'
import { library } from '../server/knowledge.ts'

const destinations = {
  feishu: { name: '飞书质检群', webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/fixture-feishu-only' },
  wecom: {
    name: '企微质检群',
    webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture-wecom-only',
  },
}
type Channel = keyof typeof destinations
type Attempt = { url: string; method?: string; body: string }
const origin = 'https://studio.example.com'
const title = '售后抽检'
const note = '请逐题核对业务回复'
const message = '内部客户编号 ABC-2025，请问营业时间'
function inspect(request: Attempt, channel: Channel, event: 'assigned' | 'completed', expected: string) {
  expect(request.url).toBe(destinations[channel].webhook)
  expect(request.method).toBe('POST')
  expect(request.body).toContain(title)
  expect(request.body).toContain(note)
  expect(request.body).toContain(event === 'assigned' ? '新挑战已分发' : '评测已完成')
  expect(request.body).not.toMatch(/ABC-2025|评审小乔|fixture-feishu|fixture-wecom|fixture-signature/)
  const card = JSON.parse(request.body)
  if (channel === 'feishu') {
    expect(card).toMatchObject({ msg_type: 'interactive', sign: expect.any(String) })
    const button = card.card.body.elements.find((e: { tag: string }) => e.tag === 'button')
    expect(button.behaviors).toEqual([{ type: 'open_url', default_url: expected }])
    return new URL(button.behaviors[0].default_url)
  }
  expect(card).toMatchObject({
    msgtype: 'template_card',
    template_card: { card_action: { url: expected }, jump_list: [{ url: expected }] },
  })
  return new URL(card.template_card.card_action.url)
}

for (const selected of ['feishu', 'wecom'] as const) {
  test(
    destinations[selected].name + '仅收到选中的分发和完成卡片，评审从租户链接登录交卷后提醒自动取消',
    async ({ page, browser }) => {
      const dataDir = mkdtempSync(join(tmpdir(), 'sc-dispatch-'))
      const shared = library(dataDir, 'platform')
      const password = randomUUID()
      const tenantId = 'dispatch-' + password.slice(0, 8)
      const prefix = '/t/' + tenantId
      const sent: Attempt[] = []
      // Real provider encoding and acknowledgement handling, with an in-process
      // transport that cannot reach Feishu or WeCom even on an unexpected URL.
      const workspace = createWorkspace({
        dataDir,
        shared,
        tenantId,
        admin: await tenantCredentials(password),
        deliveryTransport: async (url, init) => {
          sent.push({ url: String(url), method: init?.method, body: String(init?.body) })
          if (String(url) === destinations.feishu.webhook) return Response.json({ code: 0 })
          if (String(url) === destinations.wecom.webhook) return Response.json({ errcode: 0 })
          throw Error('未知测试目的地')
        },
      })
      const app = express()
      app.use(prefix, workspace.app)
      app.use(express.static('dist'))
      app.get(prefix + '/studio', (_req, res) => res.sendFile(resolve('dist/index.html')))
      const server = createServer(app)
      const context = await browser.newContext({ storageState: { cookies: [], origins: [] } })
      try {
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        const address = server.address()
        if (!address || typeof address === 'string') throw Error('工作台启动失败')
        const local = 'http://127.0.0.1:' + address.port
        const api = local + prefix + '/api'
        const restrict = (actor: Page) =>
          actor.route('**/*', (route) =>
            new URL(route.request().url()).origin === local ? route.continue() : route.abort(),
          )
        await restrict(page)
        const post = async (path: string, data: unknown) => {
          const r = await page.request.post(api + path, { data })
          expect(r.ok(), path + ' ' + r.status()).toBe(true)
          return r.json()
        }
        await post('/auth/login', { name: 'admin', password })
        const reviewer = { name: '评审小乔', password: randomUUID() }
        const staff = await post('/auth/users', { role: 'agent', ...reviewer })
        const { id } = await post('/sessions', { agentId: 'mia', name: '客户甲' })
        await post('/sessions/' + id + '/messages', { text: message })
        const endpoint = '/challenges/delivery'
        const read = async (): Promise<DeliveryState> => (await page.request.get(api + endpoint)).json()
        let settings = await read()
        for (const provider of ['feishu', 'wecom'] as const) {
          const rule: DeliveryDraft = {
            provider,
            ...destinations[provider],
            enabled: true,
            origin,
            note,
            reviewerIds: [staff.id],
            reminderMinutes: 60,
            events: ['assigned', 'completed', 'reminder'],
            ...(provider === 'feishu' ? { secret: 'fixture-signature' } : {}),
          }
          settings = await post(endpoint + '/save', { version: settings.version, rule })
        }
        expect(settings.rules).toHaveLength(2)
        const ruleId = settings.rules.find((r) => r.provider === selected)!.id
        await page.goto(local + prefix + '/studio#quality?tab=challenges')
        await page.getByRole('button', { name: '分发评测', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: '分发评测' })
        await dialog.getByLabel('挑战名称').fill(title)
        await dialog.getByRole('checkbox', { name: /评审小乔/ }).check()
        const target = (channel: Channel) =>
          dialog
            .locator('.md-options label')
            .filter({ hasText: destinations[channel].name })
            .getByRole('checkbox')
        const ignored = selected === 'feishu' ? 'wecom' : 'feishu'
        await expect(target(selected)).toBeChecked()
        await expect(target(ignored)).toBeChecked()
        await target(ignored).uncheck()
        await expect(target(ignored)).not.toBeChecked()
        expect(sent).toEqual([])
        const dispatch = page.waitForResponse(
          (r) => r.url() === api + '/challenges' && r.request().method() === 'POST',
        )
        await dialog.getByRole('button', { name: '确认分发' }).click()
        const result = await dispatch
        expect(result.ok()).toBe(true)
        expect(result.request().postDataJSON()).toMatchObject({
          deliveryIds: [ruleId],
          deliveryVersion: settings.version,
          assignees: [staff.id],
        })
        const mission: Mission = await result.json()
        expect(mission.items).toHaveLength(1)
        await expect
          .poll(async () => (await read()).logs.find((l) => l.event === 'assigned')?.status)
          .toBe('sent')
        const logs = (await read()).logs
        expect(logs).toHaveLength(2)
        expect(logs.every((l) => l.ruleId === ruleId && l.missionId === mission.id)).toBe(true)
        const reminder = logs.find((l) => l.event === 'reminder')
        expect(reminder).toMatchObject({ status: 'pending', attempts: 0 })
        expect(sent).toHaveLength(1)
        const entry = origin + prefix + '/studio#quality/' + mission.id + '?tab=challenges'
        const link = inspect(sent[0], selected, 'assigned', entry)

        const desk = await context.newPage()
        await restrict(desk)
        // Only follow the tenant path and fragment from the card on this test server.
        const localEntry = local + link.pathname + link.search + link.hash
        await desk.goto(localEntry)
        await expect(desk.getByText(message)).toHaveCount(0)
        await desk.getByLabel('账户名', { exact: true }).fill(reviewer.name)
        await desk.getByLabel('密码', { exact: true }).fill(reviewer.password)
        await desk.getByRole('button', { name: '登录', exact: true }).click()
        await expect(desk.getByRole('heading', { name: title, exact: true })).toBeVisible()
        await expect(desk).toHaveURL(localEntry)
        await desk.getByRole('button', { name: '开始挑战' }).click()
        const play = desk.getByRole('dialog', { name: '评测挑战' })
        await expect(play).toContainText(message)
        await desk.keyboard.press('1')
        await expect(play.getByRole('heading', { name: '挑战完成' })).toBeVisible()
        await play.getByRole('button', { name: '查看结果' }).click()
        await expect
          .poll(async () => (await read()).logs.find((l) => l.event === 'completed')?.status)
          .toBe('sent')
        expect(sent).toHaveLength(2)
        inspect(sent[1], selected, 'completed', entry)
        const final = await read()
        expect(final.logs).toHaveLength(3)
        expect(final.logs.every((l) => l.ruleId === ruleId && l.missionId === mission.id)).toBe(true)
        expect(final.logs.find((l) => l.id === reminder!.id)).toMatchObject({
          event: 'reminder',
          attempts: 0,
          status: 'cancelled',
        })
        await desk.reload()
        await expect(desk.getByRole('heading', { name: title, exact: true })).toBeVisible()
        await expect(desk.getByRole('button', { name: /开始挑战|继续挑战/ })).toHaveCount(0)
        expect((await read()).logs).toEqual(final.logs)
        expect(sent).toHaveLength(2)
      } finally {
        await context.close()
        server.closeAllConnections()
        server.close()
        workspace.close()
        shared.close()
        rmSync(dataDir, { recursive: true, force: true })
      }
    },
  )
}
