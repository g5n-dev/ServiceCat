import { expect, test } from '@playwright/test'
import express from 'express'
import { resolve } from 'node:path'
import { partialRequest, speechFirst } from '../scripts/dialogue-sample'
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

test('访客语音一轮四项，工作台收到两次候选，字幕和回放共用优先级与前置，访客不收到内部调度', async ({
  page,
}) => {
  const cleanup: Array<() => void> = []
  try {
    const f = await realtimeFixture({ after: (fn) => cleanup.push(fn) })
    f.service.app.use(express.static('dist'))
    f.service.app.get('/studio', (_req, res) => res.sendFile(resolve('dist/index.html')))
    const base = f.state.rules
    await f.admin.call('/rules/priority/apply', {
      base,
      rules: base.map(({ id, priority }) => ({
        id,
        priority: id === 'order.query' ? 50 : priority,
        parentId:
          id === 'order.address' ? 'order.query' : id === 'logistics.query' ? 'order.address' : undefined,
      })),
    })
    const login = await page.request.post(f.origin + '/api/auth/login', {
      data: { name: 'admin', password: f.password },
    })
    expect(login.ok()).toBeTruthy()
    const street = /SC20260518|文三路/
    await page.goto(f.origin + '/studio#sessions/' + f.id)
    await expect(page.locator('.composer textarea')).toBeVisible()
    const mic = await f.open('hybrid', true)
    f.turns.push({ draft: partialRequest, revisions: [speechFirst], text: speechFirst })
    mic.send(1)
    await mic.next('start')
    mic.send(2)
    for (let n = 0; n < 2; n++) {
      const partial = await mic.next('partial')
      expect(JSON.stringify(partial.estimate)).not.toMatch(
        /priority|approval|parent|plan|entities|orderId|文三路/,
      )
    }
    const chips = page.locator('.is-forecast .is-candidate')
    await expect(chips).toHaveCount(4)
    await expect(chips.nth(1)).toContainText('优先级 70')
    await chips.nth(2).click()
    await expect(page.locator('.is-lineage')).toContainText('修改地址 (预计需审批) → 物流查询')
    await expect(page.locator('body')).not.toContainText(street)
    expect(f.state.tasks).toHaveLength(0)
    await page.goto(f.origin + '/studio#voice/' + f.id)
    await expect(chips).toHaveCount(4)
    mic.send(3)
    await mic.next('final')
    await expect(chips).toHaveCount(0)
    const schedule = page.locator('.captions .iq-plan')
    await expect(schedule.locator('[data-rank="2"]')).toHaveAttribute('data-status', 'waiting_approval')
    await expect(schedule.locator('[data-rank="3"]')).toHaveAttribute('data-status', 'dependent')
    await expect(schedule.locator('[data-rank="4"]')).toHaveAttribute('data-dispatched', '2')
    const snapshot = structuredClone(f.state.tasks.map((j) => [j.id, j.status, j.attempts]))
    await schedule.locator('.iq-replay').click()
    const replay = page.locator('.dr-dialog')
    await replay.locator('.dr-filters').getByText('意图预判').click()
    await expect(replay.locator('.dr-index button')).toHaveCount(2)
    await replay.getByLabel('从头开始').click()
    const detail = replay.locator('.dr-detail')
    await expect(detail.locator('.is-candidate')).toHaveCount(2)
    await expect(detail).not.toContainText(street)
    await replay.getByLabel('下一步').click()
    await expect(detail.locator('.is-candidate')).toHaveCount(4)
    await expect(detail).not.toContainText(street)
    await replay.locator('.dr-filters').getByText('全部步骤').click()
    await replay.locator('.dr-index button').filter({ hasText: '等待审批' }).first().click()
    await expect(detail.locator('[data-rank="3"]')).toHaveAttribute('data-status', 'dependent')
    expect(f.state.tasks.map((j) => [j.id, j.status, j.attempts])).toEqual(snapshot)
    expect(JSON.stringify(await f.guest.call('/state'))).not.toMatch(
      /receiptLog|registrations|parentIntentId|priority|previewPlan/,
    )
  } finally {
    for (const close of cleanup.reverse()) close()
  }
})
