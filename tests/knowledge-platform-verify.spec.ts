import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'

test('平台复核后，已接入租户的访客下轮立即采用恢复排序的正文，旧回复不变', async ({ page, request }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const key = randomUUID().slice(0, 8)
  const topic = '星河耳机保修' + key
  const path = (id: string) => '/api/knowledge/platform/documents/' + id + key
  const contents = ['星河耳机保修三年。', '星河耳机保修两年。']
  const sourceUpdatedAt = Date.now() - 270 * 86400000
  try {
    for (const [i, id] of ['a', 'z'].entries()) {
      const created = await page.request.put(path(id), {
        data: {
          title: topic,
          keywords: [topic],
          content: contents[i],
          publish: true,
          sourceUpdatedAt: i ? undefined : sourceUpdatedAt,
        },
      })
      expect(created.ok()).toBeTruthy()
    }
    expect((await request.post(api + '/auth/guest', { data: {} })).ok()).toBeTruthy()
    const session = await request.post(api + '/sessions', { data: {} })
    expect(session.status()).toBe(201)
    const { id } = await session.json()
    async function ask() {
      const sent = await request.post(api + '/sessions/' + id + '/messages', {
        data: { text: topic + '多久' },
      })
      expect(sent.ok()).toBeTruthy()
      const response = await request.get(api + '/state')
      const state = await response.json()
      expect(JSON.stringify(state)).not.toMatch(/verifiedAt|freshnessAt|rankScore|sourceUpdatedAt/)
      return state.sessions[0].messages
        .filter((m: { source?: { scope: string } }) => m.source?.scope === 'platform')
        .map((m: { text: string }) => m.text)
    }
    expect(await ask()).toEqual([contents[1]])
    await page.goto('/studio#knowledge')
    await page.locator('.kb-tabs').getByText('平台知识').click()
    await page.getByLabel('搜索知识').fill(key)
    const due = page.locator('button.kb-grid').filter({ hasText: '到期复核' })
    await expect(due).toHaveCount(1)
    await due.click()
    const verified = page.waitForResponse((r) => r.url().endsWith(path('a') + '/verify'))
    await page.getByRole('button', { name: '确认内容仍有效', exact: true }).click()
    expect((await verified).ok()).toBeTruthy()
    await expect(due).toHaveCount(0)
    expect(await ask()).toEqual([contents[1], contents[0]])
  } finally {
    for (const id of ['a', 'z']) await page.request.delete(path(id))
  }
})
