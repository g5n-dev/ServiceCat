import { expect, test, type Page } from '@playwright/test'
import type { EvidenceReport } from '../evidence'
import type { TagReport } from '../evidenceOntology'
import { newWorkspace } from './commitFixture'

async function samplePage(page: Page, { manual = false, paginated = false } = {}) {
  const { prefix } = await newWorkspace(page)
  const url = prefix + '/studio#evaluations?tab=evidence'
  const post = async <T>(path: string, data: unknown): Promise<T> => {
    const response = await page.request.post(prefix + '/api' + path, { data })
    expect(response.ok(), await response.text()).toBe(true)
    return response.json()
  }
  const { id: sessionId } = await post<{ id: string }>('/sessions', { agentId: 'mia', channel: 'chat' })
  await post('/sessions/' + sessionId + '/messages', { text: '回跳校验 · 营业时间' })
  const run = 'alpha'
  const rows = Array.from({ length: 16 }, (_, i) => ({
    sampleId: 'sample-' + i,
    userText: '回跳校验 · 外部样本' + i,
    ontologyTags: '锚点',
  }))
  const extra = Array.from({ length: paginated ? 6 : 0 }, (_, i) => ({
    sampleId: 'labels-' + i,
    ontologyTags: Array.from({ length: 10 }, (_, j) => '首屏标签' + (10 * i + j)),
  }))
  await post('/evidence/import', { run, rows: [...extra, ...rows] })
  const { report } = await post<{ report: EvidenceReport }>('/evidence/sessions', { run, sessionId })
  const sample = report.a.find((s) => s.local)!
  const turnId = sample.local!
  await post('/evidence/import', { run, rows: [{ sessionId, turnId, ontologyTags: '锚点|另一个标签' }] })
  await post('/evidence/import', {
    run: 'beta',
    rows: manual
      ? ['手工配对甲', '手工配对乙'].map((userText) => ({
          sampleId: userText,
          userText,
          ontologyTags: '不同实体',
        }))
      : [{ sessionId, turnId, userText: '同编号的外部样本', ontologyTags: '不同实体' }],
  })
  const read = async (): Promise<EvidenceReport> =>
    (await page.request.get(prefix + '/api/evidence/report?run=alpha&other=beta')).json()
  const data = await read()
  const link = (index: number, remove = false) =>
    post('/evidence/link', {
      run,
      other: 'beta',
      revA: data.run.revision,
      revB: data.other!.revision,
      a: sample.id,
      b: data.b[index].id,
      remove,
    })
  if (manual) await link(0)
  async function ignore() {
    const snapshot: TagReport = await (
      await page.request.get(prefix + '/api/evidence/ontology?run=alpha')
    ).json()
    const group = snapshot.groups.find((g) => g.label === '锚点')!
    await post('/evidence/ontology', {
      run,
      runRevision: snapshot.runRevision,
      revision: group.revision,
      label: group.label,
      action: 'ignore',
    })
  }
  await page.goto(url)
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  await btn('本体标签').click()
  const target = page.locator('.eo-pair').filter({ hasText: '回跳校验 · 营业时间' })
  const trigger = target.getByRole('button', { name: '查看原轮' })
  const search = page.getByRole('searchbox', { name: '搜索样本 ID、标签或对话' })
  async function inspect() {
    await search.fill('回跳校验')
    await page.getByRole('button', { name: /显示更多/ }).click()
    await expect(trigger).toHaveCount(1)
    await trigger.click()
    await expect(page.locator('.tm-page')).toBeVisible()
    await expect(page).toHaveURL(new RegExp('#quality/' + turnId + '\\?tab=metrics$'))
  }
  return { post, btn, inspect, search, trigger, target, url, link, ignore }
}

test('本体标签从首屏外的工作台样本查看原轮，有更新批次时仍还原原顺序、筛选和原按钮', async ({ page }) => {
  const { inspect, search, trigger, target, url, post } = await samplePage(page)
  await inspect()
  await post('/evidence/import', { run: 'gamma', rows: [{ sampleId: 'fresh', ontologyTags: '新批次' }] })
  await page.goBack()
  await expect(page).toHaveURL(url)
  await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue('alpha')
  await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue('beta')
  await expect(search).toHaveValue('回跳校验')
  await expect(target).toBeInViewport()
  await expect(trigger).toBeFocused()
  await expect(trigger).toBeInViewport()
  expect(
    await page.evaluate(() =>
      /回跳校验|ev\.tagReturn/.test(JSON.stringify([history.state, localStorage, sessionStorage])),
    ),
  ).toBe(false)
  await page.reload()
  await expect(page.locator('.eo')).toHaveCount(0)
  await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue('gamma')
})

test('第二页标签回跳时索引暂不可用，只读重试后再展开原样本', async ({ page }) => {
  const { inspect, btn, search, trigger } = await samplePage(page, { paginated: true })
  const pager = page.locator('.eo-pager')
  await pager.getByRole('button', { name: '下一页' }).click()
  await expect(pager).toContainText('61–63')
  await inspect()
  await page.route(
    '**/api/evidence/ontology?*',
    (route) => route.fulfill({ status: 503, json: { error: '索引暂不可用' } }),
    { times: 1 },
  )
  await page.goBack()
  await expect(page.locator('.eo [role=alert]')).toContainText('索引暂不可用')
  await expect(page.locator('.eo-editor')).toHaveCount(0)
  await btn('重新读取').click()
  await expect(pager).toContainText('61–63')
  await expect(page.locator('.eo-item[aria-pressed=true]')).toContainText('锚点')
  await expect(search).toHaveValue('回跳校验')
  await expect(trigger).toBeFocused()
  await expect(trigger).toBeInViewport()
})

test('窄屏样本对照只定位工作台来源的 B 侧，保留搜索并读取别处更新的处置', async ({ page }) => {
  const { inspect, search, btn, target, trigger, ignore } = await samplePage(page)
  await page.setViewportSize({ width: 320, height: 568 })
  await btn('交换基准与对比').click()
  await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue('beta')
  await btn('样本对照').click()
  await inspect()
  await ignore()
  await page.goBack()
  await expect(btn('样本对照')).toHaveAttribute('aria-pressed', 'true')
  await expect(search).toHaveValue('回跳校验')
  await expect(trigger).toBeFocused()
  await expect(trigger).toBeInViewport()
  await expect(
    target.locator('.eo-sides > div').last().getByRole('button', { name: '查看原轮' }),
  ).toHaveCount(1)
  await btn('标签复核').click()
  await expect(page.locator('.eo-item').filter({ hasText: '锚点' })).toContainText('已忽略')
})

test('待处理标签在查看原轮时被他人忽略，返回后不会静默切到另一组编辑', async ({ page }) => {
  const { inspect, ignore, btn } = await samplePage(page)
  await page.getByLabel('标签复核状态').selectOption('pending')
  await inspect()
  await ignore()
  await page.goBack()
  await expect(page.locator('.eo [role=alert]')).toContainText('无法按原筛选定位样本')
  await expect(page.locator('.eo-editor')).toHaveCount(0)
  await btn('查看当前标签').click()
  await expect(page.getByLabel('标签复核状态')).toHaveValue('pending')
  await expect(page.locator('.eo-item').filter({ hasText: '锚点' })).toHaveCount(0)
  await expect(page.locator('.eo-item').first()).toContainText('另一个标签')
})

for (const reason of ['手工改配', '批次补录']) {
  test('本体标签回跳核对双侧身份与最新修订 · ' + reason, async ({ page }) => {
    const { inspect, link, post, btn, target } = await samplePage(page, { manual: true })
    await inspect()
    if (reason === '手工改配') {
      await link(0, true)
      await link(1)
    } else {
      await post('/evidence/import', { run: 'beta', rows: [{ sampleId: '手工配对甲', success: true }] })
    }
    await page.goBack()
    await expect(page.locator('.eo [role=alert]')).toContainText('无法按原筛选定位样本')
    await expect(page.locator('.eo-editor')).toHaveCount(0)
    await btn('查看当前标签').click()
    await page.getByRole('button', { name: /显示更多/ }).click()
    await expect(target).toContainText(reason === '手工改配' ? '手工配对乙' : '手工配对甲')
  })
}
