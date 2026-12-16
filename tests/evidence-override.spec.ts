import { test, expect, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { TagReport } from '../evidenceOntology'
import type { EvidenceReport } from '../evidence'
import type { Ontology } from '../ontology'

async function prepare(page: Page, mismatch = false, withRule = false) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const entities = api + '/knowledge/ontology/nodes'
  const endpoint = api + '/evidence/ontology'
  async function post<T>(path: string, data: unknown): Promise<T> {
    const response = await page.request.post(path, { data })
    expect(response.ok(), await response.text()).toBe(true)
    return response.json()
  }
  const read = async (): Promise<TagReport> =>
    (await page.request.get(endpoint + '?run=Alpha&other=Beta')).json()
  await post(entities, { type: 'product', name: '青柠' })
  const graph = await post<Ontology>(entities, { type: 'concept', name: '青柠' })
  const product = graph.nodes.find((n) => n.name === '青柠' && n.type === 'product')!
  const concept = graph.nodes.find((n) => n.name === '青柠' && n.type === 'concept')!
  const upload = async (run: string) => {
    const rows = Array.from({ length: mismatch ? 14 : 2 }, (_, i) => ({
      sampleId: 'case-' + (i + 1),
      userText: run + ' 原话 ' + (i + 1),
      ...(withRule && { reply: '预计明天到账' }),
      ontologyTags: run === 'Alpha' && i === 13 ? ['青柠', '别名'] : ['青柠'],
    }))
    return (await post<{ report: EvidenceReport }>(api + '/evidence/import', { run, rows })).report.a
  }
  const a = await upload('Alpha')
  await upload('Beta')
  const info = await read()
  for (const group of info.groups) {
    const node = info.nodes.find(
      (n) => n.id === (mismatch && group.run === 'Beta' ? concept.id : product.id),
    )!
    await post(endpoint, {
      run: group.run,
      label: group.label,
      runRevision: group.run === 'Alpha' ? info.runRevision : info.otherRevision,
      revision: group.revision,
      ...(group.label === '别名'
        ? { action: 'ignore' }
        : { action: 'confirm', nodeId: node.id, nodeRevision: node.revision }),
    })
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const pairs = page.locator('.eo-pair')
  const side = (n: number) =>
    pairs
      .filter({ has: page.getByText('case-' + n, { exact: true }) })
      .locator('.eo-sides > div')
      .first()
  const review = (n: number) => side(n).getByRole('button', { name: '单样本复核' })
  const dialog = page.getByRole('dialog', { name: '单样本复核' })
  const open = async (n: number) => {
    await review(n).click()
    await expect(dialog).toContainText('Alpha')
    await expect(dialog).toContainText('case-' + n)
    await expect(dialog.getByLabel('映射实体', { exact: true })).toHaveValue('')
  }
  const submit = async (name: string) => {
    await dialog.getByRole('button', { name, exact: true }).click()
    await expect(dialog).toHaveCount(0)
  }
  if (withRule)
    await post(api + '/evidence/rules/publish', {
      base: null,
      note: '检查回复',
      gates: [],
      checks: [{ id: crypto.randomUUID(), name: '已说明时效', type: 'includes', value: '明天' }],
    })
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  await button('本体标签').click()
  return {
    read,
    post,
    a,
    entities,
    endpoint,
    product,
    concept,
    button,
    pairs,
    side,
    review,
    dialog,
    open,
    submit,
  }
}

test('双批次冲突按单样本和标签局部改绑，保留翻页和其他规则，支持忽略、撤销和持久化', async ({ page }) => {
  const { read, a, concept, product, button, pairs, side, dialog, open, submit, review } = await prepare(
    page,
    true,
  )
  await button('样本对照').click()
  await page
    .locator('.eo-pairs')
    .getByRole('button', { name: /显示更多/ })
    .click()
  await expect(pairs).toHaveCount(14)
  const before = await read()
  const id = a.find((s) => s.data.sampleId === 'case-14')!.id
  await open(14)
  await expect(dialog.locator('.eo-decision')).toContainText('产品')
  await expect(dialog.getByRole('button', { name: '确认映射' })).toBeDisabled()
  const label = dialog.getByLabel('复核标签')
  await label.selectOption('别名')
  await expect(dialog.locator('.eo-decision')).toContainText('已忽略')
  await label.selectOption('青柠')
  await dialog.getByLabel('搜索本体实体').fill('概念')
  const picker = dialog.getByLabel('映射实体', { exact: true })
  await expect(picker.locator('option').filter({ hasText: '产品' })).toHaveCount(0)
  await picker.selectOption(concept.id)
  const req = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/evidence/ontology'))
  await submit('确认映射')
  expect((await req).postDataJSON()).toMatchObject({
    label: '青柠',
    sampleId: id,
    run: 'Alpha',
    nodeId: concept.id,
    revision: before.groups.find((g) => g.run === 'Alpha' && g.label === '青柠')!.revision,
  })
  await expect(review(14)).toBeInViewport()
  await expect(pairs.filter({ hasText: '实体一致' })).toHaveCount(1)
  await expect(pairs.filter({ hasText: '实体冲突' })).toHaveCount(13)
  await expect(side(14)).toContainText('样本例外')
  await expect(side(13)).toContainText('产品')
  const latest = await read()
  const target = latest.groups.find((g) => g.run === 'Alpha' && g.label === '青柠')!
  expect(target.nodeId).toBe(product.id)
  expect(target.overrides).toMatchObject([{ sampleId: id, status: 'confirmed', nodeId: concept.id }])
  expect(latest.groups.filter((g) => g !== target)).toEqual(
    before.groups.filter((g) => g.run !== 'Alpha' || g.label !== '青柠'),
  )
  await page.reload()
  await button('本体标签').click()
  await button('样本对照').click()
  await button('仅看例外').click()
  await expect(pairs).toHaveCount(1)
  await open(14)
  await expect(label).toHaveValue('青柠')
  await submit('仅此样本忽略')
  await expect(pairs).toContainText('确认依据不足')
  await expect(side(14)).toContainText('已忽略')
  await open(14)
  await submit('恢复跟随批次')
  await expect(pairs).toHaveCount(0)
  expect((await read()).groups.flatMap((g) => g.overrides ?? [])).toHaveLength(0)
  await button('仅看例外').click()
  await page
    .locator('.eo-pairs')
    .getByRole('button', { name: /显示更多/ })
    .click()
  await expect(side(14)).toContainText('产品')
  await expect(pairs.filter({ hasText: '实体冲突' })).toHaveCount(14)
})

test('单样本例外失效不会误继承批次，实体筛选只认有效处置，窄屏英文可重新绑定', async ({ page }) => {
  const { button, open, dialog, submit, pairs, concept, entities, side } = await prepare(page)
  await open(1)
  await dialog.getByLabel('映射实体', { exact: true }).selectOption(concept.id)
  await submit('确认映射')
  await button('样本对照').click()
  const filter = page.getByLabel('按确认实体筛选')
  await filter.selectOption(concept.id)
  await expect(pairs).toHaveCount(1)
  await expect(pairs).toContainText('实体冲突')
  await filter.selectOption('')
  const res = await page.request.put(entities + '/' + concept.id, {
    data: { revision: concept.revision, type: 'concept', name: '果味青柠' },
  })
  expect(res.ok()).toBeTruthy()
  await button('刷新标签').click()
  await expect(side(1)).toContainText('待复核例外')
  await expect(side(1)).toContainText('已确认实体 · —')
  await expect(filter.locator('option[value="' + concept.id + '"]')).toHaveCount(0)
  await expect(pairs.filter({ hasText: '待复核例外' })).not.toContainText('实体一致')
  await button('标签复核').click()
  await page.getByLabel('标签复核状态').selectOption('exceptions-stale')
  await expect(page.locator('.eo-item')).toHaveCount(1)
  await button('外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await side(1).getByRole('button', { name: 'Review sample' }).click()
  const popup = page.getByRole('dialog', { name: 'Review sample' })
  await expect(popup).toContainText('Batch default')
  expect(await popup.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await popup.getByLabel('Mapped entity').selectOption(concept.id)
  await popup.getByRole('button', { name: 'Confirm mapping' }).click()
  await expect(popup).toHaveCount(0)
  await expect(page.locator('.eo-item')).toHaveCount(0)
  await button('Compare samples').click()
  await expect(side(1)).toContainText('果味青柠')
  expect(await page.locator('.eo').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('同一标签并发处置更新共享版本，拒绝旧弹窗覆盖其他样本', async ({ page }) => {
  const { open, read, post, submit, endpoint, dialog, a, concept, side } = await prepare(page)
  await open(1)
  const before = await read()
  const g = before.groups.find((g) => g.run === 'Alpha')!
  await post(endpoint, {
    action: 'ignore',
    run: g.run,
    label: g.label,
    revision: g.revision,
    runRevision: before.runRevision,
    sampleId: a[1].id,
  })
  await dialog.getByLabel('映射实体', { exact: true }).selectOption(concept.id)
  await submit('确认映射')
  await expect(page.locator('.eo [role=alert]')).toContainText('未提交本次操作')
  await expect(side(1)).not.toContainText('样本例外')
  await expect(side(2)).toContainText('已忽略')
  expect((await read()).groups.find((g) => g.run === 'Alpha')!.overrides).toMatchObject([
    { sampleId: a[1].id, status: 'ignored' },
  ])
})

test('无需连续展开即可从另一侧原话定位末条，改绑后例外只显示该样本，规则筛选同步生效', async ({ page }) => {
  const views = new Set<string>()
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (request.method() === 'GET' && url.pathname.endsWith('/evidence/ontology'))
      views.add(url.searchParams.get('view') || 'full')
  })
  const { button, pairs, open, submit, dialog, concept, product } = await prepare(page, true, true)
  const search = page.getByLabel('搜索样本 ID、标签或对话')
  await search.fill('ＢＥＴＡ 原话 １４')
  await expect(pairs).toHaveCount(1)
  await expect(pairs).toContainText('Alpha 原话 14')
  await open(14)
  await dialog.getByLabel('映射实体', { exact: true }).selectOption(concept.id)
  await submit('确认映射')
  await expect(pairs).toContainText('实体一致')
  await expect(search).toHaveValue('ＢＥＴＡ 原话 １４')
  await search.clear()
  await page.getByLabel('标签复核状态').selectOption('exceptions')
  await expect(pairs).toHaveCount(1)
  await expect(pairs).toContainText('case-14')
  await button('规则样本对比').click()
  const rules = page.getByRole('dialog', { name: '规则样本对比' })
  const filter = rules.getByLabel('按本体实体筛选')
  await filter.selectOption(product.id)
  await expect(rules.locator('.ec-pair')).toHaveCount(13)
  await expect(rules).not.toContainText('case-14')
  await filter.selectOption(concept.id)
  await expect(rules.locator('.ec-pair')).toHaveCount(14)
  await expect(rules).toContainText('case-14')
  await page.keyboard.press('Escape')
  expect(views).toEqual(new Set(['reviewed', 'confirmed']))
})
