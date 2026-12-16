import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { Mission } from '../challenges'
import type { State } from '../shared'

test('单人评测仅转派未交题，坐席只见自己的任务，终止后刷新仍停止收票', async ({ page, browser, baseURL }) => {
  const slug = 'challenge-' + randomUUID().slice(0, 8)
  const root = '/t/' + slug
  const password = randomUUID()
  const created = await page.request.post('/api/tenants', {
    data: { slug, name: '评测任务交接', password },
  })
  expect(created.status()).toBe(201)
  const post = async (actor: Page, path: string, data: unknown) => {
    const response = await actor.request.post(root + '/api' + path, { data })
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  await post(page, '/auth/login', { name: 'admin', password })
  const createAgent = (name: string) => post(page, '/auth/users', { name, role: 'agent', password })
  const a = await createAgent('坐席甲')
  const b = await createAgent('坐席乙')
  await createAgent('坐席丙')
  const { id: sessionId } = await post(page, '/sessions', { agentId: 'mia' })
  for (const text of ['营业时间', '退货期限']) {
    await post(page, '/sessions/' + sessionId + '/messages', { text })
  }
  const state: State = await (await page.request.get(root + '/api/state')).json()
  const turns = state.sessions
    .find((s) => s.id === sessionId)!
    .messages.filter((m) => m.role === 'user')
    .map((m) => ({ sessionId, messageId: m.id }))
  expect(turns).toHaveLength(2)
  const mission: Mission = await post(page, '/challenges', {
    requestId: randomUUID(),
    title: '周末交接盲评',
    turns,
    assignees: [a.id],
    copies: 1,
  })
  const path = '/challenges/' + mission.id
  const detail = root + '/studio#quality/' + mission.id + '?tab=challenges'
  const [submitted, pending] = mission.items
  const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
  const desk = await context.newPage()
  const noControls = async () =>
    expect(desk.getByRole('button', { name: /分发评测|转派任务|终止挑战|确认裁决/ })).toHaveCount(0)
  try {
    // Commit only the first ballot so reassignment must preserve its owner and score.
    await post(desk, '/auth/login', { name: a.name, password })
    await post(desk, path + '/vote', { itemId: submitted.id, verdict: 'pass' })
    await post(desk, '/auth/login', { name: b.name, password })
    await desk.goto(root + '/studio')
    await desk.getByRole('button', { name: '评测挑战', exact: true }).click()
    await expect(desk.getByRole('heading', { name: '还没有分给你的挑战' })).toBeVisible()
    await expect(desk.getByText(mission.title)).toHaveCount(0)
    await noControls()

    await page.goto(detail)
    await expect(page.getByRole('heading', { name: mission.title })).toBeVisible()
    const dialog = page.getByRole('dialog')
    await page.getByRole('button', { name: '转派任务', exact: true }).click()
    await dialog.getByRole('combobox', { name: /^原评审/ }).selectOption(a.id)
    await dialog.getByRole('combobox', { name: /^新评审/ }).selectOption(b.id)
    const moved = page.waitForResponse(
      (r) => r.url().endsWith(path + '/reassign') && r.request().method() === 'POST',
    )
    await dialog.getByRole('button', { name: '确认转派', exact: true }).click()
    const after: Mission = await (await moved).json()
    expect(after.items.map((q) => q.assigned)).toEqual([[a.id], [b.id]])
    expect(after.items[0].result?.verdict).toBe('pass')
    await expect(dialog).toHaveCount(0)

    // The open desk receives the update over the tenant's event stream.
    await expect(desk.getByText(mission.title, { exact: true })).toBeVisible()
    await expect(desk.getByRole('button', { name: /开始挑战/ })).toBeVisible()
    await noControls()
    await desk.getByRole('button', { name: new RegExp(mission.title) }).click()
    await expect(desk).toHaveURL(detail)
    await expect(desk.getByRole('button', { name: /开始挑战/ })).toBeVisible()
    const personal: Mission = await (await desk.request.get(root + '/api' + path)).json()
    expect(personal.items.map((q) => q.id)).toEqual([pending.id])
    await noControls()

    await page.getByRole('button', { name: '终止挑战', exact: true }).click()
    await dialog.getByRole('button', { name: '确认终止', exact: true }).click()
    await expect(page.locator('.ch-page .page-head')).toContainText('已终止')
    await page.reload()
    await expect(page.locator('.ch-page .page-head')).toContainText('已终止')
    await desk.reload()
    await expect(desk.locator('.ch-page .page-head')).toContainText('已终止')
    await expect(desk.getByRole('button', { name: /开始挑战|继续挑战/ })).toHaveCount(0)
    await noControls()
    const denied = await desk.request.post(root + '/api' + path + '/vote', {
      data: { itemId: pending.id, verdict: 'pass' },
    })
    expect(denied.status()).toBe(409)
  } finally {
    await context.close()
  }
})
