import { expect, test } from '@playwright/test'
import express from 'express'
import { resolve } from 'node:path'
import { realtimeFixture } from './guestRealtimeFixture'

// Use a dedicated HTTP/SSE and guest speech runtime. Only transcription and
// microphone endpoints are local protocol peers. No browser request is stubbed.
test.use({ storageState: { cookies: [], origins: [] } })
for (const finish of [true, false]) {
  test(
    finish
      ? '语音改口经实时事件先展示版本，提交后仅显示终稿，回放可核对三次预判'
      : '访客停止上行后实时预判撤下，客服工作台不残留草稿或待办',
    async ({ page }) => {
      const cleanup: Array<() => void> = []
      try {
        const f = await realtimeFixture({ after: (fn) => cleanup.push(fn) })
        f.service.app.use(express.static('dist'))
        f.service.app.get('/studio', (_req, res) => res.sendFile(resolve('dist/index.html')))
        const login = await page.request.post(f.origin + '/api/auth/login', {
          data: { name: 'admin', password: f.password },
        })
        expect(login.ok()).toBeTruthy()
        await page.goto(f.origin + '/studio#sessions/' + f.id)
        await expect(page.locator('.composer textarea')).toBeVisible()
        const mic = await f.open('hybrid', true)
        const text = '查物流 SC20260519'
        f.turns.push({ draft: '查订单', revisions: ['查订单 SC20260518', text], text })
        mic.send(1)
        await mic.next('start')
        mic.send(2)
        for (let n = 0; n < 3; n++) await mic.next('partial')
        const forecast = page.locator('.is-forecast')
        await expect(forecast.locator('.is-current s')).toHaveText('订单查询')
        await expect(forecast.locator('.is-current b')).toHaveText('物流查询')
        await expect(forecast.locator('[data-change="已更正"] b')).toContainText('v2')
        await expect(page.locator('body')).not.toContainText(/SC2026051[89]/)
        expect(f.state.tasks).toHaveLength(0)
        if (!finish) {
          mic.socket.close()
          await expect(forecast).toHaveCount(0)
          await expect(page.locator('.intent .is-replay')).toHaveCount(0)
          expect(f.session.messages).toHaveLength(0)
          expect(f.state.tasks).toHaveLength(0)
          return
        }
        mic.send(3)
        await mic.next('final')
        await expect(forecast).toHaveCount(0)
        await expect(page.locator('.intent')).toContainText('已完成')
        await expect(page.locator('body')).toContainText('SC20260519')
        await page.locator('.intent .is-replay').click()
        const modal = page.locator('.dr-dialog')
        await modal.locator('.dr-filters').getByText('意图预判').click()
        const steps = modal.locator('.dr-index button')
        await expect(steps).toHaveCount(3)
        const detail = modal.locator('.dr-detail')
        await expect(detail).toContainText('待补充')
        await steps.nth(1).click()
        await expect(detail).toContainText('已补齐')
        await steps.last().click()
        await expect(detail.locator('.is-slots s')).toContainText('v1')
        await expect(detail.locator('.is-slots b')).toContainText('v2')
        await expect(detail).not.toContainText(/SC2026051[89]/)
        await modal.getByLabel('在回放中查找').click()
        for (const term of ['SC20260518', 'SC20260519']) {
          await modal.getByRole('searchbox').fill(term)
          await expect(modal.locator('.dr-find output')).toHaveText('无匹配')
        }
        await modal.getByRole('searchbox').fill('已更正')
        await expect(modal.locator('.dr-find output')).toHaveText('1 / 1')
        await expect(page.locator('body')).not.toContainText('SC20260518')
        expect(f.state.tasks.map((j) => j.input.orderId)).toEqual(['SC20260519'])
      } finally {
        for (const close of cleanup.reverse()) close()
      }
    },
  )
}
