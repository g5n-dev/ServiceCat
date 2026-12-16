import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { Ontology } from '../ontology'
import type { TagReport, TagGroup } from '../evidenceOntology'

test('导入前预告受影响的样本和例外，拦截过期预览，重新确认后定位目标批次的待复核样本', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const post = async <T>(path: string, data: unknown): Promise<T> => {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), await r.text()).toBeTruthy()
    return r.json()
  }
  const graph = await post<Ontology>('/knowledge/ontology/nodes', { type: 'product', name: '星云耳机' })
  const product = graph.nodes.find((n) => n.name === '星云耳机')!
  const rows = [
    { sampleId: 'order-1', userText: '耳机什么时候到？', ontologyTags: '耳机' },
    { sampleId: 'order-2', userText: '可以单买耳机盒吗？', ontologyTags: '耳机' },
  ]
  for (const run of ['基线', '售后回访']) await post('/evidence/import', { run, rows })
  const target = '售后回访'
  const read = async (): Promise<TagReport> =>
    (await page.request.get(api + '/evidence/ontology?' + new URLSearchParams({ run: target }))).json()
  const initial = await read()
  const base = { run: target, runRevision: initial.runRevision, label: '耳机' }
  const mapping = {
    ...base,
    action: 'confirm',
    nodeId: product.id,
    nodeRevision: initial.nodes.find((n) => n.id === product.id)!.revision,
  }
  const saved = await post<TagGroup>('/evidence/ontology', { ...mapping, revision: null })
  const different = await post<TagGroup>('/evidence/ontology', {
    ...base,
    action: 'ignore',
    sampleId: saved.sampleIds[1],
    revision: saved.revision,
  })
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue(target)
  await button('导入数据').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('评测批次').fill(target)
  const input = 'sampleId,ontologyTags,reply\norder-2,耳机,暂时没有单独出售。\norder-3,耳机,预计明天发货。'
  await dialog.getByLabel('粘贴数据').fill(input)
  await button('预览解析').click()
  const impact = dialog.locator('.ei-impact')
  await expect(impact).toContainText('样本 2')
  await expect(impact).toContainText('本体标签 1')
  await expect(impact).toContainText('样本例外 1')
  await expect(dialog.getByLabel('导入后查看待复核样本')).not.toBeChecked()
  await post('/evidence/ontology', { ...mapping, revision: different.revision })
  await button('确认导入').click()
  await expect(dialog.getByRole('alert')).toContainText('请重新预览')
  await expect(dialog.getByLabel('粘贴数据')).toHaveValue(input)
  await expect(button('确认导入')).toBeDisabled()
  expect((await read()).runRevision).toBe(initial.runRevision)
  await button('预览解析').click()
  await dialog.getByLabel('导入后查看待复核样本').check()
  await button('确认导入').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue(target)
  await expect(page.getByLabel('标签复核状态')).toHaveValue('changes')
  await expect(page.getByLabel('标签所属批次')).toHaveValue(target)
  const pairs = page.locator('.eo-pair')
  await expect(pairs).toHaveCount(2)
  await expect(pairs.filter({ hasText: 'order-1' })).toHaveCount(0)
  await expect(pairs.filter({ hasText: 'order-2' })).toContainText('待复核例外')
  await expect(pairs.filter({ hasText: 'order-3' })).toContainText('增量待复核')
  await button('按默认值确认增量').click()
  await expect(pairs).toHaveCount(1)
  await expect(pairs).toContainText('order-2')
  await expect(pairs).toContainText('待复核例外')
})
