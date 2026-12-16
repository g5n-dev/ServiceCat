import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { Ontology } from '../ontology'
import type { State } from '../shared'

test('知识引用区别于人工标签，按线上历史版本复核与比较，发布后旧入口失效', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const post = async (path: string, data: unknown) => {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), await r.text()).toBe(true)
    return r.json()
  }
  const publish = async (month: string) => {
    const r = await page.request.put(api + '/knowledge/tenant/documents/rewards', {
      data: {
        title: '积分规则文档',
        category: '权益有效期',
        keywords: ['积分有效期'],
        content: '积分将在每年' + month + '月底到期。',
        publish: true,
      },
    })
    expect(r.ok(), await r.text()).toBe(true)
  }
  await publish('十二')
  const { id } = await post('/sessions', { channel: 'chat', agentId: 'mia' })
  const ask = (text: string) => post('/sessions/' + id + '/messages', { text })
  await ask('请问积分有效期是多久？')
  await publish('六')
  await ask('积分有效期是多久？')
  await ask('查询订单 SC20260518')
  const state: State = await (await page.request.get(api + '/state')).json()
  const users = state.sessions.find((s) => s.id === id)!.messages.filter((m) => m.role === 'user')
  const graph: Ontology = await (await page.request.get(api + '/knowledge/ontology')).json()
  const article = graph.nodes.find((n) => n.type === 'document' && n.ref === 'rewards')!
  await post('/knowledge/ontology/tags', { sessionId: id, messageId: users[2].id, nodeId: article.id })
  await post('/quality/review', { sessionId: id, messageId: users[1].id, action: 'pass', expectedAt: null })
  await post('/badcases', {
    sessionId: id,
    messageId: users[0].id,
    cause: 'knowledge',
    status: 'open',
    expected: 'knowledge.query',
    owner: '',
    notes: '',
    outcome: '',
  })
  await page.goto(prefix + '/studio#quality?tab=metrics')
  const panel = page.locator('.rc-panel')
  const rows = panel.locator('.rc-row')
  const button = (name: string) => panel.getByRole('button', { name, exact: true })
  await page.getByRole('button', { name: '按规则找案例', exact: true }).click()
  await panel.getByLabel('选择规则或标签').selectOption(article.id)
  await expect(rows).toHaveCount(3)
  await button('仅看实际引用').click()
  await expect(rows).toHaveCount(2)
  await expect(button('版本未知')).toContainText('0')
  await button('历史版本').click()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('知识查询结果')
  await expect(rows).toContainText('十二月底')
  await expect(rows).toContainText('知识缺口')
  await rows.getByRole('checkbox').check()
  await button('全部引用').click()
  await button('已人工复核').click()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('六月底')
  await rows.getByRole('checkbox').check()
  await button('案例对比 2/4').click()
  await expect(panel.locator('table')).toContainText('实际引用版本')
  await expect(panel.locator('table')).toContainText('十二月底')
  await expect(panel.locator('table')).toContainText('六月底')
  await button('返回案例列表').click()
  await button('Badcase').click()
  await expect(rows).toHaveCount(1)
  await rows.getByRole('button', { name: '查看 Badcase' }).click()
  await expect(page).toHaveURL(/tab=cases/)
  await page.goBack()
  await expect(button('Badcase')).toHaveAttribute('aria-pressed', 'true')
  await button('返回标签关联').click()
  await expect(rows).toHaveCount(3)
  await button('仅看实际引用').click()
  await page.setViewportSize({ width: 390, height: 820 })
  await expect(rows).toHaveCount(2)
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await button('当前线上版本').click()
  await expect(rows).toHaveCount(1)
  await publish('三')
  await expect(panel.getByRole('alert')).toContainText('请返回并重新选择')
  await expect(rows).toHaveCount(0)
})
