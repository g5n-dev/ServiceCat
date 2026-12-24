import { expect, test } from '@playwright/test'
import type { Session } from '../conversation'
import { newWorkspace } from './commitFixture'

test('实时消息只显示该轮的直接分支，窄屏键盘打开对应分叉点', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const post = async (path: string, data: object) => {
    const response = await page.request.post(prefix + '/api/sessions' + path, { data })
    expect(response.ok()).toBeTruthy()
    return response.json()
  }
  const inputs = async (id: string) => {
    const { sessions } = await (await page.request.get(prefix + '/api/state')).json()
    const session = sessions.find((s: Session) => s.id === id) as Session
    return session.messages.filter((m) => m.role === 'user')
  }
  const { id } = await post('', { agentId: 'mia', name: '对照会话' })
  for (const text of ['你好', '你好', '查订单 SC20260519']) {
    await post('/' + id + '/messages', { text })
  }
  const [, second, third] = await inputs(id)
  const fork = (parent: string, messageId: string) => post('/' + parent + '/fork', { messageId })
  const child = await fork(id, second.id)
  await fork(id, second.id)
  await fork(id, third.id)
  await post('/' + child.id + '/messages', { text: '分支内的独立内容' })
  await fork(child.id, (await inputs(child.id)).at(-1)!.id)

  await page.setViewportSize({ width: 360, height: 740 })
  const open = (session: string) => page.goto(prefix + '/studio#sessions/' + session)
  await open(id)
  const transcript = page.locator('.transcript')
  const rows = transcript.locator('.incoming')
  const branches = transcript.locator('.branch-button')
  await expect(branches).toHaveCount(2)
  await expect(rows.nth(0).locator('.branch-button')).toHaveCount(0)
  await expect(rows.nth(1).locator('.branch-button')).toHaveText('分支 · 2')
  const target = rows.nth(2).getByRole('button', { name: '分支 · 1' })
  await expect(target).toBeVisible()
  await expect(transcript).not.toContainText('分支内的独立内容')
  expect(await transcript.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await target.press('Enter')
  const dialog = page.getByRole('dialog', { name: '分支对比' })
  await expect(dialog.locator('blockquote')).toHaveText(third.text)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  await open(child.id)
  await expect(transcript).toContainText('分支内的独立内容')
  await expect(branches).toHaveCount(1)
  await expect(rows.last().locator('.branch-button')).toHaveText('分支 · 1')
})
