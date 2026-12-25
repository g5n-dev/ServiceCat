import { test, expect, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { Ontology } from '../ontology'
import type { TagReport } from '../evidenceOntology'
import type { EvidenceReport } from '../evidence'

async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const route = prefix + '/studio#evaluations?tab=evidence'
  const root = prefix + '/api'
  const api = root + '/evidence'
  const entities = root + '/knowledge/ontology/nodes'
  async function post<T>(path: string, data: unknown): Promise<T> {
    const res = await page.request.post(path, { data })
    expect(res.ok(), await res.text()).toBe(true)
    return res.json()
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const read = async (): Promise<TagReport> =>
    (await page.request.get(api + '/ontology?run=alpha&other=beta')).json()
  const item = (side: 'a' | 'b', label: string) =>
    page.locator('.eo-item').filter({ has: page.locator('.eo-' + side), hasText: label })
  const choose = async (side: 'a' | 'b', label: string, id: string) => {
    await item(side, label).click()
    await page.getByLabel('映射实体', { exact: true }).selectOption(id)
    await button('确认映射').click()
    await expect(item(side, label)).toContainText('已确认')
  }
  await page.goto(route)
  await expect(page.locator('.ev-welcome')).toBeVisible()
  await expect(page.locator('.ev-tabs').getByText('本体标签')).toHaveCount(0)
  await post(entities, { name: '青柠', type: 'product' })
  const graph = await post<Ontology>(entities, { name: '青柠', type: 'concept' })
  const fruit = graph.nodes.find((n) => n.type === 'product' && n.name === '青柠')!
  const alias = graph.nodes.find((n) => n.type === 'concept' && n.name === '青柠')!
  return { root, route, api, entities, post, button, item, choose, read, fruit, alias }
}

test('跨批次标签复核须显式确认实体，同名不同 ID 和别名同 ID 按配对受控对照', async ({ page }) => {
  const { api, route, post, button, item, choose, read, fruit, alias } = await setup(page)
  await post(api + '/import', {
    run: 'alpha',
    rows: [
      { sampleId: 'pair-1', userText: '配对首条', ontologyTags: '青柠' },
      { sampleId: 'pair-2', userText: '配对次条', ontologyTags: ['青柠', '需核对'] },
      { sampleId: 'only-a', userText: '单边样本', ontologyTags: '青柠' },
    ],
  })
  await post(api + '/import', {
    run: 'beta',
    rows: [
      { sampleId: 'pair-1', userText: '另一个版本', ontologyTags: '青柠' },
      {
        sampleId: 'pair-2',
        userText: '测试别名',
        ontologyTags: 'Lime-A',
        sessionId: 'external',
        turnId: 'forged',
      },
    ],
  })
  await page.reload()
  await button('本体标签').click()
  await item('a', '青柠').click()
  await expect(page.locator('.eo-editor')).toContainText('找到多个同名实体')
  await expect(page.locator('.eo-pair')).toHaveCount(3)
  await expect(button('确认映射')).toBeDisabled()
  await expect(button('查看原轮')).toHaveCount(0)
  await choose('a', '青柠', fruit.id)
  await expect(item('b', '青柠')).toContainText('重名候选')
  await choose('b', '青柠', alias.id)
  await item('b', 'Lime-A').click()
  await expect(page.locator('.eo-editor')).toContainText('未找到同名候选')
  await choose('b', 'Lime-A', fruit.id)
  await button('样本对照').click()
  const pairs = page.locator('.eo-pair')
  await expect(pairs.filter({ hasText: 'pair-1' })).toContainText('实体冲突')
  await expect(pairs.filter({ hasText: 'pair-2' })).toContainText('待复核')
  await expect(pairs.filter({ hasText: 'only-a' })).toContainText('未配对')
  await button('标签复核').click()
  await item('a', '需核对').click()
  await button('忽略标签').click()
  await expect(item('a', '需核对')).toContainText('已忽略')
  await button('撤销处置').click()
  await expect(item('a', '需核对')).toContainText('未匹配')
  await button('忽略标签').click()
  await expect(item('a', '需核对')).toContainText('已忽略')
  await button('样本对照').click()
  await expect(pairs.filter({ hasText: 'pair-2' })).toContainText('实体一致')
  const filter = page.getByLabel('按确认实体筛选')
  await filter.selectOption(alias.id)
  await expect(pairs).toHaveCount(1)
  await expect(pairs).toContainText('配对首条')
  await button('查看本体').click()
  await expect(page).toHaveURL(/#knowledge\?tab=ontology$/)
  await page.goBack()
  await expect(page).toHaveURL(route)
  await expect(filter).toHaveValue(alias.id)
  await filter.selectOption(fruit.id)
  await expect(pairs).toHaveCount(3)
  await page.getByRole('button', { name: /仅看实体冲突/ }).click()
  await expect(pairs).toHaveCount(1)
  expect((await read()).groups.filter((g) => g.status === 'confirmed')).toHaveLength(3)
  await button('外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await expect(pairs).toContainText('Entity conflict')
  const fits = () => page.locator('.eo').evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(await fits()).toBeLessThanOrEqual(1)
  await button('Review tags').click()
  await item('a', '青柠').click()
  expect(await fits()).toBeLessThanOrEqual(1)
})

test('仅真实工作台来源可跳原轮，处置竞态与批次或实体版本变化不得误映射', async ({ page }) => {
  const { root, api, entities, post, button, item, choose, read, fruit, alias } = await setup(page)
  const { id: sessionId } = await post<{ id: string }>(root + '/sessions', {
    agentId: 'mia',
    channel: 'chat',
  })
  await post(root + '/sessions/' + sessionId + '/messages', { text: '青柠在哪里' })
  const local = (await post<{ report: EvidenceReport }>(api + '/sessions', { run: 'alpha', sessionId }))
    .report.a[0]
  const turnId = local.local!
  await post(api + '/import', { run: 'alpha', rows: [{ sessionId, turnId, ontologyTags: '青柠' }] })
  await post(api + '/import', { run: 'beta', rows: [{ sessionId, turnId, ontologyTags: '青柠' }] })
  await page.reload()
  await button('本体标签').click()
  await item('a', '青柠').click()
  await expect(button('查看原轮')).toHaveCount(1)
  await button('查看原轮').click()
  await expect(page).toHaveURL(new RegExp('#quality/' + turnId + '\\?tab=metrics$'))
  await page.goBack()
  await expect(item('a', '青柠')).toHaveAttribute('aria-pressed', 'true')
  const initial = await read()
  await post(api + '/ontology', {
    run: 'alpha',
    runRevision: initial.runRevision,
    label: '青柠',
    action: 'ignore',
    revision: null,
  })
  await page.getByLabel('映射实体', { exact: true }).selectOption(alias.id)
  await button('确认映射').click()
  await expect(page.locator('.eo [role=alert]')).toContainText('未提交本次操作')
  await expect(item('a', '青柠')).toContainText('已忽略')
  await button('撤销处置').click()
  await expect(item('a', '青柠')).toContainText('重名候选')
  await choose('a', '青柠', fruit.id)
  const update = await page.request.put(entities + '/' + fruit.id, {
    data: { name: '改名后的产品', type: fruit.type, revision: fruit.revision },
  })
  expect(update.ok()).toBeTruthy()
  await button('刷新标签').click()
  await expect(item('a', '青柠')).toContainText('需重新复核')
  await expect(button('确认映射')).toBeDisabled()
  await choose('a', '青柠', alias.id)
  await post(api + '/import', {
    run: 'alpha',
    rows: [{ sampleId: 'next', ontologyTags: '青柠', reply: '变化' }],
  })
  await button('刷新标签').click()
  await expect(page.locator('.eo [role=alert]')).toContainText('批次内容已更新')
  await expect(button('确认映射')).toHaveCount(0)
  await button('刷新批次').click()
  await expect(item('a', '青柠')).toContainText('增量待复核')
  await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue('alpha')
  await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue('beta')
})

test('大批次标签分页、检索与待处理筛选保持真实样本范围', async ({ page }) => {
  const { api, post, button, item, fruit } = await setup(page)
  await post(api + '/import', {
    run: 'long',
    rows: Array.from({ length: 65 }, (_, i) => ({
      sampleId: 'sample-' + i,
      userText: '源消息 ' + i,
      ontologyTags: '导入标签-' + String(i).padStart(2, '0'),
    })),
  })
  await page.reload()
  await button('本体标签').click()
  await expect(page.locator('.eo-item')).toHaveCount(60)
  await page.locator('.eo-pager').getByRole('button', { name: '下一页' }).click()
  await expect(page.locator('.eo-item')).toHaveCount(5)
  const search = page.getByLabel('搜索导入标签')
  await search.fill('导入标签-48')
  await expect(page.locator('.eo-item')).toHaveCount(1)
  await expect(page.locator('.eo-pair')).toContainText('sample-48')
  await page.getByLabel('映射实体', { exact: true }).selectOption(fruit.id)
  await button('确认映射').click()
  await expect(item('a', '导入标签-48')).toContainText('已确认')
  await search.clear()
  const filter = page.getByLabel('标签复核状态')
  await filter.selectOption('confirmed')
  await expect(page.locator('.eo-item')).toHaveCount(1)
  await expect(page.locator('.eo-pair')).toContainText('sample-48')
  await filter.selectOption('pending')
  await expect(item('a', '导入标签-48')).toHaveCount(0)
  await button('样本对照').click()
  await page.getByLabel('按确认实体筛选').selectOption(fruit.id)
  await expect(page.locator('.eo-pair')).toHaveCount(1)
  await expect(page.locator('.eo-pair')).toContainText('sample-48')
})

test('导入标签直达对应样本与例外处置，实体筛选对照侧不开放编辑，减弱动态不影响状态', async ({ page }) => {
  const { api, post, button, choose, fruit, read } = await setup(page)
  for (const run of ['alpha', 'beta'])
    await post(api + '/import', {
      run,
      rows: [
        { sampleId: 'pair-1', userText: '售后咨询', ontologyTags: ['青柠', '退换货'] },
        { sampleId: 'pair-2', userText: '退款进度', ontologyTags: ['青柠', '退换货'] },
      ],
    })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.reload()
  await button('本体标签').click()
  await choose('a', '青柠', fruit.id)
  await expect(page.locator('.eo-editor')).toHaveCSS('animation-name', 'eo-show')
  await expect(page.locator('.eo-item[aria-pressed=true] .eo-state')).toHaveAttribute(
    'data-state',
    'confirmed',
  )
  await expect(page.locator('.eo-item[aria-pressed=false] .eo-state svg').first()).toHaveCSS(
    'animation-name',
    'none',
  )
  await button('样本对照').click()
  const sample = page.locator('.eo-pair').filter({ hasText: 'pair-1' })
  const sides = sample.locator('.eo-sides > div')
  const chip = sides.first().getByRole('button', { name: /导入标签 · 退换货/ })
  await chip.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByLabel('复核标签')).toHaveValue('退换货')
  await dialog.getByRole('button', { name: '仅此样本忽略' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(chip).toHaveAttribute('data-state', 'ignored')
  await expect(sides.last().locator('.eo-chip').last()).toHaveAttribute('data-state', 'unmatched')
  const group = (await read()).groups.find((g) => g.run === 'alpha' && g.label === '退换货')
  expect(group?.overrides).toHaveLength(1)
  expect(group?.status).toBe('unmatched')
  await page.getByLabel('按确认实体筛选').selectOption(fruit.id)
  await expect(sides.last()).toContainText('仅供对照')
  await expect(sides.last().locator('button.eo-chip')).toHaveCount(0)
  await expect(sides.last().locator('.eo-chip')).toHaveCount(2)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await button('标签复核').click()
  await expect(page.locator('.eo-editor')).toHaveCSS('animation-name', 'none')
  await expect(page.locator('.eo-editor .eo-state svg')).toHaveCSS('animation-name', 'none')
  await page.setViewportSize({ width: 320, height: 700 })
  await expect(page.locator('.eo-chip').first()).toBeVisible()
  expect(await page.locator('.eo').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy()
})
