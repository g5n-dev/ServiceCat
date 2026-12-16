import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { TagReport } from '../evidenceOntology'
import { newWorkspace } from './commitFixture'

const name = '青柠耳机'
const alpha = 'Alpha'
const beta = 'Beta'
const sku = 'LM-Pro'
const retail = '零售版'
const plan = '保修说明'

async function prepare(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  async function post(path: string, data: unknown) {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path + ' ' + response.status()).toBeTruthy()
  }
  for (const type of ['product', 'concept']) await post('/knowledge/ontology/nodes', { type, name })
  await post('/evidence/rules/publish', {
    base: null,
    gates: [],
    note: '按实体核验',
    checks: [{ id: randomUUID(), type: 'includes', name: '包含时限', value: '今天' }],
  })
  for (const run of [alpha, beta]) {
    const a = run === alpha
    await post('/evidence/import', {
      run,
      rows: [
        {
          sampleId: 'SC-1',
          userText: run + '耳机咨询',
          reply: '今天',
          ontologyTags: a ? [sku, retail] : [plan],
        },
        { sampleId: 'SC-2', userText: run + '政策咨询', reply: '今天', ontologyTags: a ? [plan] : [sku] },
        { sampleId: 'SC-3', userText: run + '无关问题', reply: '今天', ontologyTags: ['未核实'] },
      ],
    })
  }
  const endpoint = '/evidence/ontology'
  const read = async (): Promise<TagReport> =>
    (await page.request.get(api + endpoint + '?run=' + alpha + '&other=' + beta)).json()
  const report = await read()
  const product = report.nodes.find((n) => n.type === 'product' && n.name === name)!
  const concept = report.nodes.find((n) => n.type === 'concept' && n.name === name)!
  for (const group of report.groups) {
    if (group.label === '未核实') continue
    const node = group.label === plan ? concept : product
    await post(endpoint, {
      run: group.run,
      runRevision: group.run === alpha ? report.runRevision : report.otherRevision,
      label: group.label,
      revision: group.revision,
      action: 'confirm',
      nodeId: node.id,
      nodeRevision: node.revision,
    })
  }
  const revoke = async () => {
    const data = await read()
    const groups = data.groups.filter((g) => g.run === alpha && g.nodeId === product.id)
    expect(groups).toHaveLength(2)
    for (const group of groups)
      await post(endpoint, {
        run: alpha,
        runRevision: data.runRevision,
        label: group.label,
        revision: group.revision,
        action: 'ignore',
      })
  }
  const replaceAlpha = async () => {
    await post('/evidence/remove', { run: alpha, revision: report.runRevision })
    // Reuse the batch name, external sample ID, alias and target. Only a
    // revision-bound link can distinguish this replacement from the old B.
    await post('/evidence/import', {
      run: alpha,
      rows: [{ sampleId: 'SC-1', userText: '重建后的原话', reply: '今天', ontologyTags: [sku] }],
    })
    const fresh = await read()
    expect(fresh.runRevision).not.toBe(report.runRevision)
    await post(endpoint, {
      run: alpha,
      runRevision: fresh.runRevision,
      label: sku,
      revision: null,
      action: 'confirm',
      nodeId: product.id,
      nodeRevision: product.revision,
    })
  }
  const writes: string[] = []
  page.on('request', (r) => {
    if (r.method() !== 'GET' && new URL(r.url()).pathname.startsWith(api + '/evidence')) writes.push(r.url())
  })
  const stars = prefix + '/studio#knowledge?tab=ontology'
  const evidence = prefix + '/studio#evaluations?tab=evidence'
  const links = page.getByRole('dialog', { name: '外部评测案例', exact: true })
  const entry = links.locator('.ks-item').filter({ hasText: alpha })
  const node = page.getByLabel('按确认实体筛选', { exact: true })
  const samples = page.locator('.eo-pair')
  const rules = page.getByRole('dialog', { name: '规则样本对比', exact: true })
  const selected = rules.getByLabel('按本体实体筛选', { exact: true })
  const pairs = rules.locator('.ec-pair')
  const open = () => page.locator('.er-bar').getByRole('button', { name: '规则样本对比' }).click()
  await page.goto(stars)
  await page.getByLabel('搜索实体').fill(name)
  await page.locator('.ks aside .ks-item').filter({ hasText: '产品' }).click()
  await expect(page.locator('.ks aside h2')).toHaveText(name)
  await page.getByRole('button', { name: '外部评测案例', exact: true }).click()
  await expect(entry).toContainText('样本 1')
  await expect(entry).toContainText(sku)
  await expect(entry).toContainText(retail)
  const enter = async () => {
    await entry.click()
    await expect(page).toHaveURL(evidence)
    await expect(node).toHaveValue(product.id)
  }
  return {
    links,
    entry,
    enter,
    revoke,
    replaceAlpha,
    product,
    concept,
    stars,
    node,
    samples,
    pairs,
    rules,
    selected,
    open,
    writes,
    path: api + endpoint,
    reportPath: api + '/evidence/report',
  }
}

test('星图按实体进入单批规则，索引延迟、失败及重试均不暴露未筛选样本', async ({ page }) => {
  const { enter, node, product, concept, samples, pairs, rules, selected, open, writes, path } =
    await prepare(page)
  await enter()
  await expect(samples).toHaveCount(1)
  await expect(samples).toContainText('SC-1')
  await expect(samples).toContainText('#' + product.id.slice(-8))
  // Record even short-lived unfiltered renders, including before the request failed.
  const exposed = await page.evaluateHandle(() => {
    const leaked = new Set<string>()
    const observer = new MutationObserver(() => {
      for (const summary of document.querySelectorAll('.ec-pair summary')) {
        if (/SC-2|SC-3/.test(summary.textContent ?? '')) leaked.add(summary.textContent!)
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      return [...leaked]
    }
  })
  let release!: () => void
  const hold = new Promise<void>((r) => {
    release = r
  })
  await page.route(
    (url) => url.pathname === path && url.searchParams.get('layout') === 'compact',
    async (route) => {
      await hold
      await route.fulfill({ status: 503, json: { error: '暂时无法加载实体索引' } })
    },
    { times: 1 },
  )
  try {
    await open()
    await expect(rules.getByRole('searchbox')).toBeVisible()
    await expect(pairs).toHaveCount(0)
  } finally {
    release()
  }
  await expect(rules.getByRole('alert')).toContainText('暂时无法加载实体索引')
  await expect(rules.getByRole('button', { name: /清除本体筛选/ })).toBeVisible()
  await expect(pairs).toHaveCount(0)
  await rules.getByRole('button', { name: '重试', exact: true }).click()
  await expect(selected).toHaveValue(product.id)
  await expect(pairs).toHaveCount(1)
  await expect(pairs.locator('summary')).toContainText('SC-1')
  expect(await exposed.evaluate((finish) => finish())).toEqual([])
  await exposed.dispose()
  await selected.selectOption(concept.id)
  await expect(pairs.locator('summary')).toContainText('SC-2')
  await selected.selectOption('')
  await expect(pairs).toHaveCount(3)
  await page.keyboard.press('Escape')
  await expect(node).toHaveValue(product.id)
  await expect(samples).toHaveCount(1)
  expect(writes).toEqual([])
})

test('星图手动增加对比批次并交换 A/B 时按相同实体 ID 保留样本对照与规则筛选，回退回到原实体', async ({
  page,
}) => {
  const { links, enter, node, product, concept, samples, pairs, rules, selected, open, writes, stars } =
    await prepare(page)
  await enter()
  const left = page.getByLabel('基准批次', { exact: true })
  const right = page.getByLabel('对比批次', { exact: true })
  await right.selectOption(beta)
  for (const swap of [false, true]) {
    if (swap) await page.getByRole('button', { name: '交换基准与对比' }).click()
    await expect(left).toHaveValue(swap ? beta : alpha)
    await expect(right).toHaveValue(swap ? alpha : beta)
    await expect(node).toHaveValue(product.id)
    await expect(samples).toHaveCount(2)
    await expect(samples.filter({ hasText: '实体冲突' })).toHaveCount(2)
    await open()
    await expect(selected).toHaveValue(product.id)
    await expect(pairs).toHaveCount(2)
    const scope = rules.getByLabel('复核范围')
    for (const side of ['a', 'b']) {
      const useAlpha = swap ? side === 'b' : side === 'a'
      await scope.selectOption(side)
      await expect(pairs).toHaveCount(1)
      await expect(pairs.locator('summary')).toContainText(useAlpha ? 'SC-1' : 'SC-2')
      await pairs.locator('summary').click()
      await expect(pairs.locator('.ec-detail').nth(side === 'a' ? 1 : 0)).toContainText(
        '未命中当前实体，可单独复核',
      )
      const badges = pairs.locator('.ec-detail .ec-mapped .tag')
      await expect(badges).toHaveCount(2)
      await expect(badges.nth(side === 'a' ? 0 : 1)).toHaveAttribute('title', product.id)
      await expect(badges.nth(side === 'a' ? 1 : 0)).toHaveAttribute('title', concept.id)
    }
    await page.keyboard.press('Escape')
    await expect(node).toHaveValue(product.id)
  }
  await page.goBack()
  await expect(page).toHaveURL(stars)
  await expect(links.locator('.ks-item')).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(page.locator('.ks aside h2')).toHaveText(name)
  await expect(page.locator('.ks aside .ks-row').first()).toContainText('产品')
  expect(writes).toEqual([])
})

test('入口打开后撤销全部关联，旧链接的规则对比保持零命中，手动清除才显示其他样本', async ({ page }) => {
  const {
    links,
    entry,
    enter,
    revoke,
    product,
    concept,
    samples,
    pairs,
    rules,
    selected,
    open,
    writes,
    node,
  } = await prepare(page)
  await revoke()
  await enter()
  await expect(samples).toHaveCount(0)
  await expect(node.locator('option:checked')).toContainText('当前实体没有确认记录')
  await page.setViewportSize({ width: 320, height: 568 })
  await open()
  await expect(selected).toHaveValue(product.id)
  await expect(pairs).toHaveCount(0)
  await expect(rules).toContainText('没有符合条件的样本')
  await expect(rules.getByRole('button', { name: '连续复核', exact: true })).toBeDisabled()
  expect(await rules.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await selected.selectOption('')
  await expect(pairs).toHaveCount(3)
  await selected.selectOption(concept.id)
  await expect(pairs.locator('summary')).toContainText('SC-2')
  await page.keyboard.press('Escape')
  await expect(samples).toHaveCount(0)
  await page.goBack()
  await expect(links.locator('.ks-item')).toHaveCount(1)
  await expect(links.locator('.ks-item')).toContainText(beta)
  await expect(entry).toHaveCount(0)
  expect(writes).toEqual([])
})

test('星图反序选两批，返回仍定位原基准，阻止按旧链接误入同名重建的 B 批次', async ({ page }) => {
  const {
    links,
    replaceAlpha,
    product,
    stars,
    node,
    samples,
    pairs,
    rules,
    selected,
    open,
    writes,
    reportPath,
  } = await prepare(page)
  const choose = (run: string, action: string) =>
    links
      .locator('.ks-linked-run')
      .filter({ hasText: run })
      .getByRole('button', { name: action, exact: true })
  const back = page.getByRole('button', { name: '返回知识星图', exact: true })
  const compare = choose(alpha, '与基准对比')
  const previous = choose(beta, '取消基准')
  const left = page.getByLabel('基准批次', { exact: true })
  const right = page.getByLabel('对比批次', { exact: true })
  async function expectPair() {
    await expect(left).toHaveValue(beta)
    await expect(right).toHaveValue(alpha)
    await expect(node).toHaveValue(product.id)
    await expect(samples).toHaveCount(2)
  }
  async function returnToLinks() {
    await back.click()
    await expect(page).toHaveURL(stars)
    await expect(previous).toBeVisible()
    await expect(compare).toBeVisible()
    await expect(links.locator('.ks-item')).toHaveCount(2)
  }
  await page.setViewportSize({ width: 320, height: 568 })
  await choose(alpha, '设为基准').click()
  await choose(alpha, '取消基准').click()
  await choose(beta, '设为基准').click()
  await expect(previous).toBeVisible()
  expect(await links.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await compare.click()
  await expectPair()
  await open()
  await expect(selected).toHaveValue(product.id)
  await expect(pairs).toHaveCount(2)
  await rules.getByLabel('复核范围').selectOption('a')
  await expect(pairs.locator('summary')).toContainText('SC-2')
  await page.keyboard.press('Escape')
  await returnToLinks()
  await compare.click()
  await expectPair()
  await returnToLinks()

  // The list and star links still agree. Replace B only after the browser
  // requests the report, so the second revision check must reject it.
  let replaced = false
  await page.route(
    (url) => url.pathname === reportPath && url.searchParams.get('other') === alpha,
    async (route) => {
      await replaceAlpha()
      replaced = true
      await route.continue()
    },
    { times: 1 },
  )
  await compare.click()
  await expect(page.getByRole('alert')).toContainText('本体关联的批次已被删除或更新')
  expect(replaced).toBe(true)
  await expect(page.locator('body')).not.toContainText('重建后的原话')
  await expect(samples).toHaveCount(0)
  await returnToLinks()
  await compare.click()
  await expectPair()
  await expect(samples.filter({ hasText: 'SC-1' })).toContainText('重建后的原话')
  expect(writes).toEqual([])
})

test('星图进入历史规则与草稿时只比较命中实体，结论按对应版本计算，关闭保留草稿', async ({ page }) => {
  const { links, product, enter, selected, pairs, rules, path, open, writes } = await prepare(page)
  const url = path.replace(/ontology$/, 'rules')
  const data = await (await page.request.get(url)).json()
  const v1 = data.versions[0]
  const published = await page.request.post(url + '/publish', {
    data: {
      base: v1.id,
      gates: [],
      note: '次日时效',
      checks: [{ id: randomUUID(), name: '检查次日', type: 'includes', value: '明天' }],
    },
  })
  expect(published.ok()).toBeTruthy()
  await expect(links).toContainText('产品 · #' + product.id.slice(-8))
  await enter()
  async function check(version: string, verdict: string) {
    await expect(rules.locator('.ec-rule')).toContainText(version)
    await expect(selected).toHaveValue(product.id)
    await expect(pairs).toHaveCount(1)
    await expect(pairs.locator('summary')).toContainText('SC-1')
    await expect(pairs.locator('summary')).toContainText('A ' + verdict)
    await page.keyboard.press('Escape')
  }
  await open()
  await check('V2', '未通过')
  await page.locator('[data-edit-rules]').click()
  const dialog = page.getByRole('dialog', { name: '评测规则', exact: true })
  await dialog.getByRole('button', { name: '版本历史' }).click()
  await dialog.getByLabel('选择版本').selectOption(v1.id)
  const button = dialog.getByRole('button', { name: '包含时限' })
  await button.click()
  await check('V1', '通过')
  await expect(dialog.getByLabel('选择版本')).toHaveValue(v1.id)
  await dialog.getByRole('button', { name: '恢复为草稿' }).click()
  await dialog.getByLabel('检查内容').fill('后天')
  await button.click()
  await check('草稿预览', '未通过')
  await expect(dialog.getByLabel('检查内容')).toHaveValue('后天')
  expect(writes).toEqual([])
})

test('返回星图后不会沿用同名重建的基准，刷新失败与重试不会沿用旧的双批入口', async ({ page }) => {
  const { links, replaceAlpha, path, entry, product, writes } = await prepare(page)
  const baseline = links.locator('.ks-linked-run').filter({ hasText: alpha })
  await baseline.getByRole('button', { name: '设为基准' }).press('Enter')
  await links.getByRole('button', { name: '与基准对比' }).press('Enter')
  await expect(page.getByLabel('按确认实体筛选')).toHaveValue(product.id)
  await replaceAlpha()
  await page.getByRole('button', { name: '返回知识星图' }).click()
  await expect(entry).toBeVisible()
  await expect(links.getByRole('button', { name: '设为基准' })).toHaveCount(2)
  await baseline.getByRole('button', { name: '设为基准' }).click()
  await page.route(
    (url) => url.pathname === path + '/links',
    (route) => route.fulfill({ status: 503, json: { error: '暂时无法读取批次' } }),
    { times: 1 },
  )
  await links.getByRole('button', { name: '刷新' }).click()
  await expect(links.getByRole('alert')).toContainText('暂时无法读取批次')
  await expect(links.locator('.ks-item')).toHaveCount(0)
  await expect(links.getByRole('button', { name: '与基准对比' })).toHaveCount(0)
  await links.getByRole('button', { name: '重试' }).click()
  await expect(links.locator('.ks-item')).toHaveCount(2)
  await expect(baseline.getByRole('button', { name: '取消基准' })).toBeVisible()
  expect(writes).toEqual([])
})
