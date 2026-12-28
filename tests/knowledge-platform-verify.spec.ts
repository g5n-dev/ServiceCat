import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'

for (const [name, oldAnswer, conflict] of [
  ['平台复核后，已接入租户的访客下轮立即采用恢复排序的正文，旧回复不变', '星河耳机保修期两年。', false],
  ['保修条款互相矛盾时提示人工核实，不采信排名第一的答案', '星河耳机保修三年。', true],
] as const) {
  test(name, async ({ page, request }) => {
    const { prefix } = await newWorkspace(page)
    const api = prefix + '/api'
    const key = randomUUID().slice(0, 8)
    // An alphanumeric UUID prefix in a title may be read as a model number,
    // changing which claims refer to this product. Keep it in the document ID.
    const topic = '星河耳机保修'
    const path = (id: string) => '/api/knowledge/platform/documents/' + id + key
    const contents = [oldAnswer, '星河耳机保修两年。']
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
        if (conflict) expect(state.sessions[0].messages.at(-1).text).toContain('请联系人工客服核实')
        return state.sessions[0].messages
          .filter((m: { source?: { scope: string } }) => m.source?.scope === 'platform')
          .map((m: { text: string }) => m.text)
      }
      expect(await ask()).toEqual(conflict ? [] : [contents[1]])
      await page.goto('/studio#knowledge')
      await page.locator('.kb-tabs').getByText('平台知识').click()
      await page.getByLabel('搜索知识').fill(topic)
      const due = page.locator('button.kb-grid').filter({ hasText: '到期复核' })
      await expect(due).toHaveCount(1)
      await due.click()
      const verified = page.waitForResponse((r) => r.url().endsWith(path('a') + '/verify'))
      await page.getByRole('button', { name: '确认内容仍有效', exact: true }).click()
      expect((await verified).ok()).toBeTruthy()
      await expect(due).toHaveCount(0)
      expect(await ask()).toEqual(conflict ? [] : [contents[1], contents[0]])
    } finally {
      for (const id of ['a', 'z']) await page.request.delete(path(id))
    }
  })
}
