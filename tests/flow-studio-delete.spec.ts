import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { Flow, State } from '../shared'

const flow = (name: string): Flow => ({
  id: 'flow-' + randomUUID(),
  name,
  enabled: false,
  nodes: [
    { id: 'start', type: 'trigger', x: 0, y: 100, label: '收到请求', value: '*' },
    { id: 'reply', type: 'reply', x: 260, y: 100, label: '回复用户', value: '{{result}}' },
  ],
  edges: [{ id: 'start-reply', source: 'start', target: 'reply' }],
})

async function waitFlowGone(request: Page['request'], id: string) {
  await expect
    .poll(async () => {
      const state: State = await (await request.get('/api/state')).json()
      return state.flows.some((f) => f.id === id)
    })
    .toBe(false)
}

test('流程列表经 SSE 收缩后，画布不崩，下拉不再包含已删除流程', async ({ page, request }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const a = flow('画布保留流程 A')
  const b = flow('临时流程 B')
  expect((await request.post('/api/flows', { data: a })).ok()).toBeTruthy()
  expect((await request.post('/api/flows', { data: b })).ok()).toBeTruthy()
  try {
    await page.goto('/studio#flow/' + a.id)
    await expect(page.locator('.st-canvas')).toBeVisible()

    // Another session deletes B while the editor is open.
    expect((await request.delete('/api/flows/' + b.id)).ok()).toBeTruthy()
    await waitFlowGone(request, b.id)

    await expect(page.locator('.st-canvas')).toBeVisible()
    await expect(page.getByLabel('当前流程').getByText(b.name)).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    await request.delete('/api/flows/' + a.id)
    await request.delete('/api/flows/' + b.id)
  }
})

test('当前流程被另一会话删除后，编辑器保留本地草稿且不抛未捕获错误', async ({ page, request }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const a = flow('当前流程 A')
  expect((await request.post('/api/flows', { data: a })).ok()).toBeTruthy()
  try {
    await page.goto('/studio#flow/' + a.id)
    await expect(page.locator('.st-canvas')).toBeVisible()

    expect((await request.delete('/api/flows/' + a.id)).ok()).toBeTruthy()
    await waitFlowGone(request, a.id)

    // The mounted editor keeps its local draft; it must not dereference the
    // missing persisted flow or throw an uncaught error.
    await expect(page.locator('.st-canvas')).toBeVisible()
    expect(errors).toEqual([])
  } finally {
    await request.delete('/api/flows/' + a.id)
  }
})
