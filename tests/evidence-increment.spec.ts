import { test, expect, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { TagReport } from '../evidenceOntology'
import type { Ontology } from '../ontology'

async function prepare(page: Page) {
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
    (await page.request.get(endpoint + '?run=alpha&other=beta')).json()
  await post(entities, { type: 'product', name: '青柠' })
  const graph = await post<Ontology>(entities, { type: 'concept', name: '青柠' })
  const product = graph.nodes.find((n) => n.name === '青柠' && n.type === 'product')!
  const concept = graph.nodes.find((n) => n.name === '青柠' && n.type === 'concept')!
  const upload = (run: string, ...names: string[]) =>
    post(api + '/evidence/import', {
      run,
      rows: names.map((sampleId) => ({
        sampleId,
        userText: '咨询青柠 ' + sampleId,
        ontologyTags: run === 'alpha' ? ['青柠', '附注'] : ['青柠'],
      })),
    })
  await upload('alpha', 'original')
  await upload('beta', 'original', 'added-1', 'added-2')
  const info = await read()
  const node = info.nodes.find((n) => n.id === product.id)!
  for (const group of info.groups) {
    await post(endpoint, {
      run: group.run,
      label: group.label,
      runRevision: group.run === 'alpha' ? info.runRevision : info.otherRevision,
      revision: group.revision,
      ...(group.label === '附注'
        ? { action: 'ignore' }
        : { action: 'confirm', nodeId: node.id, nodeRevision: node.revision }),
    })
  }
  await upload('alpha', 'added-1', 'added-2')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const item = (label: string) =>
    page.locator('.eo-item').filter({ has: page.locator('.eo-a'), hasText: label })
  const pairs = page.locator('.eo-pair')
  const pair = (id: string) => pairs.filter({ has: page.getByText(id, { exact: true }) })
  const open = async () => {
    await pair('added-1')
      .locator('.eo-sides > div')
      .first()
      .getByRole('button', { name: '单样本复核' })
      .click()
    await expect(dialog.getByLabel('复核标签')).toHaveValue('青柠')
  }
  const dialog = page.getByRole('dialog', { name: '单样本复核' })
  const submit = async (name: string) => {
    await dialog.getByRole('button', { name, exact: true }).click()
    await expect(dialog).toHaveCount(0)
  }
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  await page.getByLabel('基准批次', { exact: true }).selectOption('alpha')
  await page.getByLabel('对比批次', { exact: true }).selectOption('beta')
  await button('本体标签').click()
  await item('青柠').click()
  return { button, item, pairs, pair, open, dialog, submit, read, upload, endpoint, concept, product }
}

test('追加标签仅复核增量，例外不计入批量影响，确认与忽略按原默认值分别生效', async ({ page }) => {
  const { button, item, pairs, pair, open, dialog, submit, read, endpoint, concept, product } =
    await prepare(page)
  const panel = page.locator('.eo-increment')
  await expect(page.locator('.eo-top')).toContainText('增量待复核 2 条样本')
  await expect(panel).toContainText('增量待复核 · 2 条样本')
  await expect(pair('original')).toContainText('实体一致')
  await expect(pair('added-1')).not.toContainText(/实体一致|实体冲突/)
  await button('样本对照').click()
  await button('仅看增量').click()
  await expect(pairs).toHaveCount(2)
  await expect(pair('original')).toHaveCount(0)
  await button('仅看增量').click()
  await button('标签复核').click()
  await button('查看增量样本').click()
  await expect(page.getByLabel('标签复核状态')).toHaveValue('increment')
  await expect(pairs).toHaveCount(2)
  await open()
  await expect(dialog.locator('.eo-decision')).toContainText('批次默认值尚未生效')
  await expect(dialog.getByLabel('映射实体', { exact: true })).toHaveValue('')
  await dialog.getByLabel('映射实体', { exact: true }).selectOption(concept.id)
  await submit('确认映射')
  await expect(panel).toContainText('增量待复核 · 1 条样本')
  await expect(panel).toContainText('保留所有样本例外')
  await expect(pairs).toHaveCount(1)
  await expect(pair('added-2')).toBeVisible()
  const before = await read()
  const original = before.groups.find((g) => g.run === 'alpha' && g.label === '青柠')!
  expect(original.pendingSampleIds).toHaveLength(2)
  expect(original.overrides?.[0].nodeId).toBe(concept.id)
  await button('查看全部样本').click()
  async function apply(name: string) {
    const request = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(endpoint))
    await button(name).click()
    await expect(panel).toHaveCount(0)
    return (await request).postDataJSON()
  }
  const confirmed = await apply('按默认值确认增量')
  expect(confirmed).toMatchObject({
    action: 'confirm',
    run: 'alpha',
    runRevision: before.runRevision,
    revision: original.revision,
    nodeId: product.id,
  })
  expect(confirmed).not.toHaveProperty('sampleId')
  await expect(pair('added-1')).not.toContainText(/实体一致|实体冲突/)
  await item('附注').click()
  await expect(panel).toContainText('尚未忽略')
  await button('外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await expect(panel).toContainText('Changes to review')
  expect(await page.locator('.eo').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  const ignored = await apply('Apply default to changes')
  expect(ignored).toMatchObject({ action: 'ignore', run: 'alpha', label: '附注' })
  expect(ignored).not.toHaveProperty('nodeId')
  await button('Compare samples').click()
  await expect(pair('original')).toContainText('Same entities')
  await expect(pair('added-1')).toContainText('Entity conflict')
  await expect(pair('added-2')).toContainText('Same entities')
  const updated = (await read()).groups
  expect(updated.every((g) => !g.pendingSampleIds?.length)).toBe(true)
  expect(updated.find((g) => g.run === 'alpha' && g.label === '青柠')?.overrides).toEqual(original.overrides)
})

test('移除增量样本例外后不误用批次默认值，旧弹窗拒绝覆盖后续追加', async ({ page }) => {
  const { button, item, open, dialog, submit, read, upload, endpoint, concept } = await prepare(page)
  await open()
  await submit('仅此样本忽略')
  await expect(item('青柠')).toContainText('增量待复核 1')
  await open()
  await expect(dialog).toContainText('移除例外后仍需复核')
  await submit('恢复跟随批次')
  await expect(item('青柠')).toContainText('增量待复核 2')
  await open()
  await expect(dialog.locator('.eo-decision')).toContainText('批次默认值尚未生效')
  await dialog.getByLabel('映射实体', { exact: true }).selectOption(concept.id)
  await upload('alpha', 'added-3')
  const response = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(endpoint))
  await submit('确认映射')
  expect((await response).status()).toBe(409)
  await expect(page.locator('.eo [role=alert]').filter({ hasText: '批次内容已更新' })).toBeVisible()
  await button('刷新批次').click()
  await expect(item('青柠')).toContainText('增量待复核 3')
  expect((await read()).groups.every((g) => !g.overrides?.length)).toBe(true)
})
