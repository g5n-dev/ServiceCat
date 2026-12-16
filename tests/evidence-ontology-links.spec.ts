import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { Ontology } from '../ontology'
import type { TagReport } from '../evidenceOntology'

test('外部 CSV 先映射标签再从规则筛出已确认实体，星图反查按样本去重并拦截同名旧批次', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const url = prefix + '/studio#evaluations?tab=evidence'
  const api = prefix + '/api'
  async function post<T>(path: string, data: unknown): Promise<T> {
    const res = await page.request.post(api + path, { data })
    expect(res.ok(), await res.text()).toBe(true)
    return res.json()
  }
  const run = '耳机试用'
  const graph = await post<Ontology>('/knowledge/ontology/nodes', { name: '星云耳机', type: 'product' })
  const node = graph.nodes.find((n) => n.name === '星云耳机')!
  await post('/evidence/rules/publish', {
    base: null,
    note: '测试退款到账时效',
    gates: [],
    checks: [{ id: randomUUID(), name: '说明到账日期', type: 'includes', value: '明天' }],
  })
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(url)
  await page.locator('.page-head').getByRole('button', { name: '导入数据' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('评测批次').fill(run)
  await dialog
    .getByLabel('粘贴数据')
    .fill(
      [
        'sampleId,reply,ontology_tags',
        'first,明天到账,星云耳机|AuralX',
        'second,无法确定,AuralX',
        'third,明天回复,同类产品',
      ].join('\n'),
    )
  await btn('预览解析').click()
  await expect(dialog).toContainText('本体标签')
  await btn('确认导入').click()
  await expect(dialog).toHaveCount(0)
  await btn('本体标签').click()
  const item = (name: string) => page.locator('.eo-item').filter({ hasText: name })
  await item('星云耳机').click()
  await expect(page.getByLabel('映射实体', { exact: true })).toHaveValue(node.id)
  await btn('规则样本对比').click()
  await expect(dialog).toContainText('未确认标签不会参与实体筛选')
  await page.keyboard.press('Escape')
  for (const label of ['星云耳机', 'AuralX']) {
    await item(label).click()
    await page.getByLabel('映射实体', { exact: true }).selectOption(node.id)
    await btn('确认映射').click()
    await expect(item(label)).toContainText('已确认')
  }
  await btn('规则样本对比').click()
  const pairs = dialog.locator('.ec-pair')
  await expect(pairs).toHaveCount(3)
  await dialog.getByLabel('按本体实体筛选').selectOption(node.id)
  await expect(pairs).toHaveCount(2)
  await expect(dialog).not.toContainText('third')
  await pairs.filter({ hasText: 'first' }).locator('summary').click()
  await expect(dialog.locator('.ec-mapped .tag')).toHaveCount(1)
  await expect(dialog.locator('.ec-mapped')).toContainText('星云耳机')
  await expect(dialog.getByRole('button', { name: '查看轮次' })).toHaveCount(0)
  await dialog.getByRole('searchbox').fill('星云耳机')
  await expect(pairs).toHaveCount(2)
  await dialog.getByRole('searchbox').clear()
  await page.keyboard.press('Escape')
  await page.locator('.eo-editor').getByRole('button', { name: '查看本体' }).click()
  await expect(page.locator('.ks aside h2')).toHaveText('星云耳机')
  await btn('外部评测案例').click()
  const link = dialog.locator('.ks-item')
  await expect(link).toHaveCount(1)
  await expect(link).toContainText('样本 2')
  await expect(link).toContainText('AuralX')
  await link.click()
  await expect(page).toHaveURL(url)
  await expect(page.getByLabel('按确认实体筛选')).toHaveValue(node.id)
  await expect(page.locator('.eo-pair')).toHaveCount(2)
  await expect(btn('查看原轮')).toHaveCount(0)
  await page.goBack()
  await expect(link).toHaveCount(1)
  await page.setViewportSize({ width: 320, height: 568 })
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  const snap: TagReport = await (
    await page.request.get(api + '/evidence/ontology?' + new URLSearchParams({ run }))
  ).json()
  await post('/evidence/remove', { run, revision: snap.runRevision })
  await post('/evidence/import', {
    run,
    rows: [{ sampleId: 'new-id', reply: '替换后的内容', ontologyTags: 'AuralX' }],
  })
  await link.click()
  await expect(page.getByRole('alert')).toContainText('本体关联的批次已被删除或更新')
  await expect(page.locator('body')).not.toContainText('替换后的内容')
  await page.goBack()
  await expect(dialog).toContainText('当前实体没有已确认的评测样本')
})
