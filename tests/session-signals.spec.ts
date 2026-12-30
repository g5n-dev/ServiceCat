import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { Session, State } from '../shared'
import { newWorkspace } from './commitFixture'

test('访客回执回到原轮，播放异常筛选、任务导航、知识核验和复核可原路返回', async ({ page }, info) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const { prefix } = await newWorkspace(page)
  const client = prefix + '/api/client'
  const post = async (url: string, data: unknown = {}) => {
    const response = await page.request.post(url, { data })
    expect(response.ok(), await response.text()).toBeTruthy()
    return response.json()
  }
  await post(client + '/auth/guest')
  const { id } = await post(client + '/sessions', { channel: 'voice' })
  const path = client + '/sessions/' + id
  const text = '取消订单 SC20260518'
  await post(path + '/messages', { text })
  await post(path + '/messages', { text: '查询订单 SC20260519' })
  const state = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
  const [input, reply] = (await state()).sessions[0].messages
  const report = { messageId: reply.id, attemptId: randomUUID(), manual: false }
  const studio = prefix + '/studio'
  await page.goto(studio + '#sessions/' + id)
  const board = page.getByRole('region', { name: '对话看板' })
  const click = (name: string) => board.getByRole('button', { name, exact: true }).click()
  for (const name of ['语音处理', '对话策略']) await board.getByRole('switch', { name }).click()
  await expect(board).toContainText('第 2 轮')
  await click('上一轮')
  await expect(page.locator('.transcript [data-match]')).toContainText(text)
  await expect(board).toContainText('待审批')
  await post(path + '/playback', { ...report, phase: 'failed' })
  await post(path + '/playback', { ...report, manual: true, attemptId: randomUUID(), phase: 'ended' })
  await expect(board).toContainText('浏览器播放失败')
  await expect(board).toContainText('手动重听')
  await expect(board).toContainText('浏览器报告播完')
  await page.screenshot({ animations: 'disabled', path: info.outputPath('session-board.png') })
  const { tasks } = await state()
  const approval = tasks.find((j) => j.status === 'waiting_approval')!
  await board.getByRole('button', { name: /关联任务/ }).click()
  await expect(page.locator('.op-detail')).toContainText('SC20260518')
  await page.goBack()
  await expect(board).toContainText('第 1 轮')
  await post(prefix + '/api/tasks/' + approval.id + '/approve')
  await expect(board).toContainText('已完成')
  await click('复盘本轮')
  const tuning = page.locator('.turn-tuning')
  await expect(tuning).toHaveAttribute('open', '')
  await expect(tuning).toContainText('手动重听 · 浏览器报告播完')
  await expect(tuning).toContainText('自动播报 · 浏览器播放失败')
  await page.screenshot({ animations: 'disabled', path: info.outputPath('turn-followup.png') })
  const original = page.url()
  await tuning.getByRole('button', { name: '带原问和答复核验' }).click()
  await expect(page.getByLabel('模拟问题')).toHaveValue(text)
  await expect(page.getByLabel('候选回复', { exact: true })).toHaveValue(reply.text)
  expect(
    await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])),
  ).not.toContain(text)
  await page.getByRole('button', { name: '批量复测', exact: true }).click()
  await expect(page.getByLabel('复测问题')).toHaveValue(text)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '返回原轮次' }).click()
  await expect(page).toHaveURL(original)
  await expect(tuning.getByRole('button', { name: '带原问和答复核验' })).toBeFocused()
  await tuning.getByRole('button', { name: '展开完整时间线' }).click()
  await expect(page.locator('.tm-timeline')).toContainText('自动播报 · 播放失败')
  await page.keyboard.press('Escape')
  await expect(board).toContainText('第 1 轮')
  await click('跟随最新')
  await expect(board).toContainText('第 2 轮')
  await expect(board).not.toContainText('浏览器播放失败')
  await page.goto(studio + '#quality?tab=metrics')
  await page.locator('.tm-panels').getByRole('button', { name: '调优跟进' }).click()
  await page.locator('.tm-summary button').filter({ hasText: '播放异常' }).click()
  await expect(page.locator('.tm-item')).toHaveCount(1)
  await page.locator('.tm-item').click()
  await expect(tuning).toHaveAttribute('open', '')
  await page.getByRole('button', { name: /通过并继续/ }).click()
  await expect(tuning).toContainText('复核通过')
  await expect.poll(async () => (await state()).sessions[0].turnReviews?.[input.id]).toBeTruthy()
  expect((await state()).tasks).toHaveLength(tasks.length)
  expect(errors).toEqual([])
})

test('看板绑定定位消息，失效链接不借最新轮次，英文窄屏保留开关与操作', async ({ page }, info) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/sessions'
  const s: Session = await (await page.request.post(api, { data: { agentId: 'mia' } })).json()
  const query = '查询订单 SC20260519'
  await page.request.post(api + '/' + s.id + '/messages', { data: { text: query } })
  await page.setViewportSize({ width: 320, height: 690 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' })
  await page.goto(prefix + '/studio#sessions/' + s.id + '?message=removed')
  const board = page.locator('.session-board')
  await board.getByRole('switch', { name: '对话策略' }).click()
  await expect(board).toContainText('没有关联的轮次事件')
  await expect(board).not.toContainText(query)
  await board.getByRole('button', { name: '跟随最新' }).click()
  await expect(board).toContainText(query)
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.reload()
  await expect(board.getByRole('switch', { name: 'Policy' })).toHaveAttribute('aria-checked', 'true')
  await board.getByRole('switch', { name: 'Speech' }).click()
  await expect(board).toContainText('Turn 1')
  await expect(board).toContainText('No speech data')
  await page.screenshot({ animations: 'disabled', path: info.outputPath('session-narrow.png') })
  expect(await board.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await board.getByRole('button', { name: 'Review turn' }).click()
  await expect(page.locator('.turn-tuning')).toContainText('Turn follow-up')
  expect(
    await page.locator('.td-evidence').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1)
})
