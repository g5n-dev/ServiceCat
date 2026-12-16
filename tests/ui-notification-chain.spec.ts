import { expect, test } from '@playwright/test'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { createWorkspace } from '../server/app.ts'
import { library } from '../server/knowledge.ts'
import type { DeliveryState } from '../missionDelivery.ts'

for (const provider of ['feishu', 'wecom'] as const)
  test(
    provider + ' 卡片试发返回业务拒绝，取消重试无副作用，确认重试只更新原记录并在刷新后保留',
    async ({ page }) => {
      const signed = provider === 'feishu'
      // Local Studio through the real router, outbox and card encoder. The provider
      // transport is an in-process function and never opens a network connection.
      const dataDir = mkdtempSync(join(tmpdir(), 'sc-delivery-'))
      const shared = library(dataDir, 'platform')
      const attempts: { url: string; body: string }[] = []
      const app = createWorkspace({
        dataDir,
        shared,
        deliveryTransport: async (url, init) => {
          attempts.push({ url: String(url), body: String(init?.body) })
          return Response.json(
            signed
              ? { code: attempts.length === 1 ? 19021 : 0 }
              : { errcode: attempts.length === 1 ? 40058 : 0 },
          )
        },
      })
      app.app.use(express.static('dist'))
      app.app.get('/studio', (_req, res) => res.sendFile(resolve('dist/index.html')))
      const server = createServer(app.app)
      try {
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        const address = server.address()
        if (!address || typeof address === 'string') throw Error('工作台启动失败')
        const base = 'http://127.0.0.1:' + address.port
        const path = base + '/api/challenges/delivery'
        const password =
          process.env.SERVICECAT_ADMIN_PASSWORD ||
          readFileSync(join(dataDir, 'admin-password'), 'utf8').trim()
        expect(
          (await page.request.post(base + '/api/auth/login', { data: { name: 'admin', password } })).ok(),
        ).toBe(true)
        const read = async (): Promise<DeliveryState> => (await page.request.get(path)).json()
        await page.goto(base + '/studio#quality?tab=challenges')
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        const modal = page.getByRole('dialog', { name: '卡片通知', exact: true })
        const log = modal.locator('.md-log')
        const change = async (action: string, name: string) => {
          const pending = page.waitForResponse(
            (r) => r.url() === path + '/' + action && r.request().method() === 'POST',
          )
          await button(name).click()
          const response = await pending
          expect(response.ok()).toBeTruthy()
          return (await response.json()) as DeliveryState
        }
        const hook = signed
          ? 'https://open.feishu.cn/open-apis/bot/v2/hook/local-fixture-only'
          : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=local-fixture-only'
        await button('卡片通知').click()
        await button('新增规则').click()
        await modal.getByLabel('通知渠道').selectOption(provider)
        await modal.getByLabel('规则名称').fill('隔离通知测试')
        await modal.getByLabel('工作台地址').fill('https://studio.example.com')
        await modal.getByLabel('机器人 Webhook', { exact: true }).fill(hook)
        const key = modal.getByLabel('签名密钥', { exact: true })
        if (signed) await key.fill('test-signature-key')
        else await expect(key).toHaveCount(0)
        const saved = await change('save', '保存规则')
        expect(saved.rules).toMatchObject([{ enabled: false, signed, provider }])
        await button('测试发送').click()
        expect(attempts).toHaveLength(0)
        const queued = await change('test', '确认发送')
        expect(queued.logs).toHaveLength(1)
        const id = queued.logs[0].id
        await expect(log).toContainText('发送失败')
        await expect(log).toContainText(signed ? '飞书签名校验失败' : '机器人拒绝消息')
        expect((await read()).logs).toMatchObject([{ id, attempts: 1, status: 'failed' }])
        await button('重试').click()
        await button('取消').click()
        expect(attempts).toHaveLength(1)
        await button('重试').click()
        await change('retry', '确认重试')
        await expect(log).toContainText('已送达机器人')
        await page.reload()
        await button('卡片通知').click()
        await modal.getByRole('button', { name: /发送记录/ }).click()
        await expect(log).toHaveCount(1)
        await expect(log).toContainText('已送达机器人')
        await expect(log).toContainText('已尝试 2')
        const current = await read()
        expect(current.logs).toMatchObject([{ id, attempts: 2, status: 'sent' }])
        const db = new DatabaseSync(join(dataDir, 'challenges.sqlite'), { readOnly: true })
        try {
          expect(db.prepare('SELECT id, attempts, status FROM delivery_outbox').all()).toEqual([
            { id, attempts: 2, status: 'sent' },
          ])
        } finally {
          db.close()
        }
        expect(JSON.stringify(current)).not.toMatch(/local-fixture-only|test-signature-key/)
        expect(attempts).toHaveLength(2)
        for (const sent of attempts) {
          expect(sent.url).toBe(hook)
          expect(JSON.parse(sent.body)).toMatchObject(
            signed ? { sign: expect.any(String), msg_type: 'interactive' } : { msgtype: 'template_card' },
          )
          expect(sent.body).not.toMatch(/local-fixture-only|test-signature-key/)
        }
        await modal.getByRole('button', { name: /分发规则/ }).click()
        await button('删除').click()
        await change('delete', '确认删除')
        await expect(button('新增规则')).toBeVisible()
        expect((await read()).rules).toHaveLength(0)
      } finally {
        server.closeAllConnections()
        server.close()
        app.close()
        shared.close()
        rmSync(dataDir, { recursive: true, force: true })
      }
    },
  )
