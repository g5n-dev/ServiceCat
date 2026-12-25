import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { Ontology } from '../ontology'
import type { State } from '../shared'

test('规则、提示词与知识星图双向定位轮次，跨维度对比、人工增删本体标签、返回与窄屏', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(api + path, { data })
    expect(res.ok(), await res.text()).toBe(true)
    return res.json()
  }
  const graph = async (): Promise<Ontology> => (await page.request.get(api + '/knowledge/ontology')).json()
  const doc = '/knowledge/tenant/documents/rewards'
  const publish = async () =>
    expect(
      (
        await page.request.put(api + doc, {
          data: {
            title: '积分规则文档',
            category: '权益有效期',
            keywords: ['积分有效期'],
            content: '积分将在每年十二月底到期。',
            publish: true,
          },
        })
      ).ok(),
    ).toBe(true)
  await publish()
  const product = '星云会员'
  await post('/knowledge/ontology/nodes', { type: 'product', name: product })
  const nodes = (await graph()).nodes
  const node = nodes.find((n) => n.type === 'product')!
  const article = nodes.find((n) => n.type === 'document' && n.ref === 'rewards')!
  const topic = nodes.find((n) => n.type === 'category' && n.name === '权益有效期')!
  const id = (await post('/sessions', { agentId: 'mia', channel: 'chat' })).id
  const a = '查询订单 SC20260518',
    b = '查询订单 SC20260519',
    c = '请问积分有效期是多久？'
  for (const text of [a, b, c]) await post('/sessions/' + id + '/messages', { text })
  const state: State = await (await page.request.get(api + '/state')).json()
  const rule = state.rules.find((r) => r.type === 'order.query')!
  const panel = page.locator('.rc-panel')
  const rows = panel.locator('.rc-row')
  const row = (text: string) => rows.filter({ hasText: text })
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const kind = panel.getByLabel('索引维度')
  const choice = panel.getByLabel('选择规则或标签')
  await page.goto(prefix + '/studio#intents')
  await page.locator('.st-rule').filter({ hasText: 'order.query' }).click()
  await btn('历史轮次').click()
  await expect(kind).toHaveValue('intent')
  await expect(choice).toHaveValue(rule.id)
  await expect(rows).toHaveCount(2)
  await row(a).getByRole('checkbox').check()
  await row(a).getByRole('button', { name: '标注案例' }).click()
  await panel.getByLabel('搜索本体实体').fill('星云')
  await panel.getByLabel('选择本体实体').selectOption(node.id)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await btn('添加标签').click()
  await expect(row(a)).toContainText(product)
  const added = panel.locator('.rc-edit [data-added="true"]')
  await expect(added).toContainText(product)
  await expect(added).toHaveCSS('animation-name', 'rc-added')
  await expect(row(a).locator('[data-added=true]')).toHaveCount(0)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(added).toHaveCSS('animation-name', 'none')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  expect((await graph()).tags).toHaveLength(1)
  const search = panel.getByLabel('搜索原话、回复、规则或标签')
  await search.fill(product)
  await expect(rows).toHaveCount(1)
  await search.fill('订单查询')
  await expect(rows).toHaveCount(2)
  await search.clear()
  await row(a)
    .getByRole('button', { name: /已标注.*星云会员/ })
    .click()
  await expect(rows).toHaveCount(1)
  await expect(choice).toHaveValue(node.id)
  await expect(panel.getByLabel('仅人工标注')).toBeChecked()
  await btn('查看本体实体').click()
  await expect(page.locator('.ks aside h2')).toHaveText(product)
  await btn('关联案例').click()
  await expect(choice).toHaveValue(node.id)
  await expect(row(a)).toHaveCount(1)
  await page.goBack()
  await page.goBack()
  await expect(panel.getByLabel('仅人工标注')).toBeChecked()
  await btn('叠加筛选').click()
  await expect(kind).toHaveValue('intent')
  await choice.selectOption(rule.id)
  await expect(rows).toHaveCount(1)
  await expect(row(a)).toContainText('意图 · 订单查询')
  await expect(row(a)).toContainText('能力 · 订单查询')
  await choice.selectOption(state.rules.find((r) => r.type === 'knowledge.query')!.id)
  await expect(rows).toHaveCount(0)
  await panel.getByRole('button', { name: /移除筛选.*星云会员/ }).click()
  await expect(row(c)).toHaveCount(1)
  await kind.selectOption('ontology')
  await choice.selectOption(article.id)
  await expect(rows).toHaveCount(1)
  await expect(row(c)).toContainText('积分规则文档')
  await choice.selectOption(topic.id)
  await expect(row(c)).toHaveCount(1)
  await row(c).getByRole('checkbox').check()
  await btn('案例对比 2/4').click()
  const table = panel.locator('table')
  await expect(table).toContainText(a)
  await expect(table).toContainText(c)
  await expect(table).toContainText(product)
  await expect(table).toContainText('十二月底')
  await expect(table.locator('td[data-diff=true]').first()).toBeVisible()
  await panel.getByLabel('只看差异').check()
  await expect(table).not.toContainText('策略版本')
  await expect(table).toContainText('本体标签')
  await btn('设为基准').click()
  await expect(table.locator('thead th').nth(1)).toContainText('轮次 3')
  await table.getByRole('button', { name: /轮次 1/ }).click()
  await expect(page).toHaveURL(/#quality\/[^?]+\?tab=metrics$/)
  await page.goBack()
  await expect(table).toBeVisible()
  await btn('返回案例列表').click()
  await expect(choice).toHaveValue(topic.id)
  await kind.selectOption('capability')
  await choice.selectOption('order.query')
  await expect(rows).toHaveCount(2)
  await row(a).locator('.rc-input').click()
  await page.locator('.td-versions button').filter({ hasText: '策略版本' }).click()
  await expect(kind).toHaveValue('policy')
  await expect(choice).not.toHaveValue('')
  await expect(rows).toHaveCount(3)
  await page.goBack()
  await btn('本体标签').click()
  await expect(panel.locator('.rc-edit')).toContainText(a)
  await panel.getByLabel('移除标签 ' + product).click()
  await expect(row(a)).not.toContainText(product)
  expect((await graph()).tags ?? []).toEqual([])
  await page.keyboard.press('Escape')
  await page.goto(prefix + '/studio#policies')
  await btn('策略案例').click()
  await expect(kind).toHaveValue('policy')
  await page.goto(prefix + '/studio#quality')
  await btn('提示词案例').click()
  await expect(kind).toHaveValue('prompt')
  await expect(rows).toHaveCount(3)
  await page.keyboard.press('Escape')
  expect((await page.request.delete(api + doc)).ok()).toBe(true)
  await publish()
  const replacement = (await graph()).nodes.find((n) => n.type === 'document' && n.ref === 'rewards')!
  expect(replacement.id).not.toEqual(article.id)
  await btn('按规则找案例').click()
  await choice.selectOption(replacement.id)
  await expect(rows).toHaveCount(0)
  await page.keyboard.press('Escape')
  await btn('外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await btn('Find cases by rule').click()
  await panel.getByLabel('Choose a rule or tag').selectOption('')
  await row(b).getByRole('button', { name: 'Tag case' }).click()
  await expect(panel.getByLabel('Choose an entity')).toBeVisible()
  const dialog = page.getByRole('dialog')
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('从轮次列表限定范围，跨会话保留最多四个案例并更换基准', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  for (let n = 0; n < 5; n++) {
    const { id } = await (
      await page.request.post(prefix + '/api/sessions', { data: { agentId: 'mia', channel: 'chat' } })
    ).json()
    expect(
      (
        await page.request.post(prefix + '/api/sessions/' + id + '/messages', {
          data: { text: '查订单 SC2026051' + n },
        })
      ).ok(),
    ).toBe(true)
  }
  await page.goto(prefix + '/studio#quality?tab=metrics')
  const filter = page.getByLabel('搜索轮次', { exact: true })
  const open = page.getByRole('button', { name: '按规则找案例' })
  const panel = page.locator('.rc-panel')
  const rows = panel.locator('.rc-row')
  await filter.fill('SC20260512')
  await open.click()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('SC20260512')
  await page.keyboard.press('Escape')
  await filter.clear()
  await open.click()
  await expect(rows).toHaveCount(5)
  for (let i = 0; i < 4; i++) await rows.nth(i).getByRole('checkbox').check()
  await expect(rows.last().getByRole('checkbox')).toBeDisabled()
  await panel.getByRole('button', { name: '案例对比 4/4' }).click()
  await expect(panel.locator('thead th')).toHaveCount(5)
  const last = await panel.locator('thead th').last().locator('.ad-link').first().innerText()
  await panel.getByRole('button', { name: '设为基准' }).last().click()
  await expect(panel.locator('thead th').nth(1)).toContainText(last)
  await page.setViewportSize({ width: 320, height: 568 })
  const dialog = page.getByRole('dialog')
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await panel.getByRole('button', { name: '清空选择' }).click()
  await expect(rows.last().getByRole('checkbox')).toBeEnabled()
})
