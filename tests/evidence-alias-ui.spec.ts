import { randomUUID } from 'node:crypto'
import { test, expect, type Locator, type Page } from '@playwright/test'
import type { TagReport } from '../evidenceOntology'
import { newWorkspace } from './commitFixture'

const name = '青柠专业版无线耳机全球联合售后服务保障计划'.repeat(2)
const sku = 'LIME-WIRELESS-PRO-INDIVIDUAL-LIMITED-EDITION-2026'
const originalModel = 'ＬＩＭＥ　   Ｐｒｏ　耳机零售版'
const model = 'LIME Pro 耳机零售版'
const policy = '区域保修条款'
const pending = '待核备件'
const ignored = '旧包装'

async function prepare(page: Page, english = false) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  async function post(path: string, data: unknown) {
    const result = await page.request.post(api + path, { data })
    expect(result.ok(), path + ' ' + result.status()).toBeTruthy()
  }
  for (const type of ['product', 'concept']) await post('/knowledge/ontology/nodes', { type, name })
  await post('/evidence/rules/publish', {
    base: null,
    gates: [],
    checks: [{ id: randomUUID(), name: '售后规则', type: 'includes', value: '保修' }],
    note: '同名核验',
  })
  const alpha = 'Alpha',
    beta = 'Beta'
  for (const run of [alpha, beta]) {
    const a = run === alpha
    await post('/evidence/import', {
      run,
      rows: [
        {
          sampleId: 'SC-1',
          userText: run + ' 原话',
          reply: a ? '保修一年' : '需要查询',
          ontologyTags: a ? [sku, policy, originalModel, ignored, pending] : [policy],
        },
        {
          sampleId: 'SC-3',
          userText: run + ' 原话 3',
          reply: '保修一年',
          ontologyTags: [sku],
        },
        {
          sampleId: 'SC-2',
          userText: run + ' 原话 2',
          reply: '保修一年',
          ontologyTags: a ? [policy] : [sku],
        },
      ],
    })
  }
  const endpoint = '/evidence/ontology'
  const read = async (): Promise<TagReport> =>
    (await page.request.get(api + endpoint + '?run=Alpha&other=Beta')).json()
  const snapshot = await read()
  const product = snapshot.nodes.find((n) => n.name === name && n.type === 'product')!
  const concept = snapshot.nodes.find((n) => n.name === name && n.type === 'concept')!
  for (const group of snapshot.groups) {
    if (group.label === pending) continue
    const node = group.label === policy ? concept : product
    await post(endpoint, {
      run: group.run,
      runRevision: group.run === alpha ? snapshot.runRevision : snapshot.otherRevision,
      revision: group.revision,
      label: group.label,
      ...(group.label === ignored
        ? { action: 'ignore' }
        : { action: 'confirm', nodeId: node.id, nodeRevision: node.revision }),
    })
  }
  const writes: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === api + endpoint) writes.push(r.url())
  })
  // Simulate a decision in another tab after the browser loaded its entity
  // index. Only SC-1 on A loses these aliases. SC-3 still uses the same SKU.
  const revoke = async () => {
    const current = await read()
    const groups = current.groups.filter((g) => g.run === alpha && g.nodeId === product.id)
    expect(groups).toHaveLength(2)
    const sampleId = groups.find((g) => g.label === model)!.sampleIds[0]
    for (const group of groups)
      await post(endpoint, {
        run: alpha,
        runRevision: current.runRevision,
        sampleId,
        revision: group.revision,
        label: group.label,
        action: 'ignore',
      })
  }
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue(alpha)
  if (english) {
    await page.getByRole('button', { name: '外观与语言' }).click()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.keyboard.press('Escape')
  }
  await page.setViewportSize({ width: 320, height: 568 })
  const title = english ? 'Compare rule cases' : '规则样本对比'
  await page.locator('.er-bar').getByRole('button', { name: title }).click()
  const hub = page.getByRole('dialog', { name: title, exact: true })
  const entity = hub.getByLabel(english ? 'Filter by ontology entity' : '按本体实体筛选', { exact: true })
  const pairs = hub.locator('.ec-pair')
  const first = pairs.filter({ has: page.getByText('SC-1', { exact: true }) })
  const sides = first.locator('.ec-detail')
  await expect(entity).toBeVisible()
  const dialog = page.getByRole('dialog', {
    name: english ? 'Review sample' : '单样本复核',
    exact: true,
  })
  const tags = dialog.getByLabel(english ? 'Tag to review' : '复核标签', {
    exact: true,
  })
  return { entity, product, concept, pairs, first, sides, hub, writes, dialog, tags, revoke }
}

const suffix = (id: string) => '#' + id.slice(-8)
const badge = (side: Locator, id: string) => side.locator('.ec-mapped .tag[title="' + id + '"]')
async function fits(container: Locator) {
  const overflow = await container.evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(overflow).toBeLessThanOrEqual(1)
}

test('窄屏用键盘区分同名实体，只列当前样本生效的别名，退出后回到原徽标', async ({ page }) => {
  const { first, sides, hub, product, concept, writes, dialog, tags } = await prepare(page)
  const summary = first.locator('summary')
  await summary.press('Enter')
  const a = sides.first(),
    b = sides.last()
  const productButton = badge(a, product.id)
  const conceptButton = badge(a, concept.id)
  await expect(a.locator('.ec-tag-counts')).toContainText('已确认 3')
  await expect(a.locator('.ec-mapped button')).toHaveCount(2)
  await expect(productButton).toContainText('产品 · ' + suffix(product.id))
  await expect(conceptButton).toContainText('概念 · ' + suffix(concept.id))
  await expect(badge(b, product.id)).toHaveCount(0)
  await fits(hub)
  await fits(productButton)
  await page.keyboard.press('Tab')
  await expect(a.getByRole('button', { name: '单样本复核', exact: true })).toBeFocused()
  const buttons = a.locator('.ec-mapped button')
  for (const control of [buttons.first(), buttons.last()]) {
    await page.keyboard.press('Tab')
    await expect(control).toBeFocused()
    const isProduct = (await control.getAttribute('title')) === product.id
    const id = isProduct ? product.id : concept.id
    await page.keyboard.press('Enter')
    await expect(dialog).toContainText('Alpha 原话')
    await expect(dialog.locator('.ec-alias')).toContainText(name)
    await expect(dialog.locator('.ec-alias')).toContainText(suffix(id))
    await expect(tags.locator('option')).toHaveText(isProduct ? [sku, model] : [policy])
    await expect(tags).toHaveValue(isProduct ? sku : policy)
    if (isProduct) {
      await tags.press('Space')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await expect(tags).toHaveValue(model)
    }
    await expect(dialog.locator('.eo-decision')).toContainText(suffix(id))
    await fits(dialog)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(control).toBeFocused()
    await expect(control).toBeInViewport()
  }
  expect(writes).toEqual([])
})

test('英文窄屏实体筛选的类型和短编号可区分，可按完整编号与短编号检索，别名不跨侧', async ({ page }) => {
  const { entity, hub, pairs, dialog, tags, product, concept, writes } = await prepare(page, true)
  const scope = hub.getByLabel('Review scope')
  const search = hub.getByRole('searchbox')
  const second = pairs.filter({ has: page.getByText('SC-2', { exact: true }) })
  await expect(entity.locator('option')).toHaveCount(3)
  for (const [id, type] of [
    [product.id, 'Product'],
    [concept.id, 'Concept'],
  ]) {
    await entity.selectOption(id)
    const selected = await entity.evaluate((el: HTMLSelectElement) => el.selectedOptions[0].text)
    expect(selected.startsWith(type + ' · ' + suffix(id))).toBeTruthy()
    await fits(hub)
    await fits(entity)
  }
  await expect(pairs).toHaveCount(2)
  await entity.selectOption('')
  await expect(pairs).toHaveCount(3)
  await search.fill(suffix(concept.id))
  await expect(pairs).toHaveCount(2)
  await expect(second).toBeVisible()
  await search.fill(product.id)
  await expect(pairs).toHaveCount(3)
  await search.fill(originalModel)
  await expect(pairs).toHaveCount(1)
  await expect(pairs.locator('summary')).toContainText('SC-1')
  await search.clear()
  await scope.selectOption('b')
  await entity.selectOption(product.id)
  await expect(pairs).toHaveCount(2)
  await second.locator('summary').press('Enter')
  const button = badge(second.locator('.ec-detail').last(), product.id)
  await button.press('Enter')
  await expect(dialog).toContainText('Beta 原话 2')
  await expect(tags.locator('option')).toHaveText([sku])
  await fits(tags)
  await expect(dialog.locator('.eo-selected-label')).toBeHidden()
  await expect(dialog.locator('.ec-alias')).toContainText('Product')
  await expect(dialog.locator('.eo-override')).toContainText('Sample SC-2')
  await fits(dialog)
  await page.keyboard.press('Escape')
  await expect(button).toBeFocused()
  await expect(entity).toHaveValue(product.id)
  await expect(scope).toHaveValue('b')
  expect(writes).toEqual([])
})

test('从产品徽标复核一个别名后另一个仍生效，重开仅列剩余映射，不影响同名概念或对侧', async ({ page }) => {
  const { first, sides, product, concept, writes, dialog, tags, hub } = await prepare(page)
  await first.locator('summary').click()
  const a = sides.first()
  const button = badge(a, product.id)
  await button.click()
  await expect(tags.locator('option')).toHaveText([sku, model])
  await tags.selectOption(model)
  const search = dialog.getByLabel('搜索本体实体')
  const picker = dialog.getByLabel('映射实体', { exact: true })
  await search.fill(product.id.toUpperCase())
  await expect(picker.locator('option')).toHaveCount(2)
  await expect(picker.locator('option').last()).toHaveAttribute('value', product.id)
  const [request] = await Promise.all([
    page.waitForRequest(
      (r) => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/evidence/ontology'),
    ),
    dialog.getByRole('button', { name: '仅此样本忽略' }).click(),
  ])
  expect(request.postDataJSON()).toMatchObject({
    run: 'Alpha',
    action: 'ignore',
    label: model,
    queueEntityId: product.id,
  })
  await expect(dialog).toHaveCount(0)
  await expect(hub.locator('.ec-queue')).toHaveAttribute('aria-busy', 'false')
  await expect(button).toBeFocused()
  await expect(a.locator('.ec-tag-counts')).toContainText('已确认 2')
  await expect(a.locator('.ec-tag-counts')).toContainText('已忽略 2')
  await expect(badge(a, concept.id)).toBeVisible()
  await expect(badge(sides.last(), concept.id)).toBeVisible()
  await button.press('Enter')
  await expect(tags.locator('option')).toHaveText([sku])
  await expect(tags).toBeDisabled()
  await page.keyboard.press('Escape')
  expect(writes).toHaveLength(1)
})

test('打开前两个别名均被撤销，禁止改写同名实体，退出后焦点回到当前侧的复核入口', async ({ page }) => {
  const { first, sides, product, concept, hub, writes, dialog, tags, revoke } = await prepare(page)
  await first.locator('summary').press('Enter')
  const a = sides.first()
  const trigger = badge(a, product.id)
  const review = a.getByRole('button', { name: '单样本复核', exact: true })
  await expect(trigger).toBeVisible()
  await revoke()
  await trigger.press('Enter')
  await expect(dialog).toContainText('此样本与所选实体已无有效关联')
  await expect(tags).toHaveCount(0)
  await expect(
    dialog.getByRole('button', { name: /确认映射|仅此样本忽略|恢复跟随批次|沿用默认值/ }),
  ).toHaveCount(0)
  await fits(dialog)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toHaveCount(0)
  await expect(badge(a, concept.id)).toBeVisible()
  await expect(a.locator('.ec-tag-counts')).toContainText('已忽略 3')
  await expect(a.locator('.ec-tag-counts')).toContainText('已确认 1')
  await expect(review).toBeFocused()
  await expect(review).toBeInViewport()
  await fits(hub)
  expect(writes).toEqual([])
})

test.describe('触控设备的原生选择器', () => {
  test.use({ hasTouch: true })
  test('仅一个别名时，禁用的原生下拉外仍可直接读取完整标签', async ({ page }) => {
    const { first, sides, product, dialog, tags, writes, pairs } = await prepare(page)
    await first.locator('summary').tap()
    await badge(sides.first(), product.id).tap()
    const current = dialog.locator('.eo-selected-label')
    await expect(current).toBeVisible()
    await expect(current).toHaveText(sku)
    await fits(current)
    await tags.selectOption(model)
    await expect(current).toHaveText(model)
    await fits(dialog)
    await dialog.getByRole('button', { name: '关闭', exact: true }).tap()
    await expect(dialog).toHaveCount(0)
    const second = pairs.filter({ has: page.getByText('SC-2', { exact: true }) })
    await second.locator('summary').tap()
    await badge(second.locator('.ec-detail').last(), product.id).tap()
    await expect(tags).toBeDisabled()
    await expect(current).toBeVisible()
    await expect(current).toHaveText(sku)
    expect(writes).toEqual([])
  })
})
