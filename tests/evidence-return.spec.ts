import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { EvidenceReport } from '../evidence'
import type { RuleHistory } from '../evidenceRules'
import type { TagReport } from '../evidenceOntology'
import { newWorkspace } from './commitFixture'

async function visitTurn(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  async function post<T>(path: string, data: unknown): Promise<T> {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path + ' ' + response.status()).toBe(true)
    return response.json()
  }
  const a = '基准批次'
  const b = '候选批次'
  const label = '蓝牙耳机'
  const query = 'internal-' + randomUUID()
  const text = '请问营业时间？'
  const sampleId = 'SC-LOCAL'
  const reportUrl = prefix + '/studio#evaluations?tab=evidence'
  const upload = async (run: string, rows: unknown[]) =>
    (await post<{ report: EvidenceReport }>('/evidence/import', { run, rows })).report.run
  await post('/evidence/rules/publish', {
    base: null,
    gates: [],
    checks: [
      { id: randomUUID(), name: '说明时段', type: 'includes', value: '每天' },
      { id: randomUUID(), name: '禁用过期话术', type: 'excludes', value: '已经过期' },
    ],
    note: '回查营业时间',
  })
  await post('/knowledge/ontology/nodes', { name: label, type: 'product' })
  const { id: sessionId } = await post<{ id: string }>('/sessions', { agentId: 'mia', channel: 'chat' })
  await post('/sessions/' + sessionId + '/messages', { text })
  // Only the last pair has a genuine workbench source. The other samples put it
  // beyond the first page and the search phrase occurs only on the other side.
  const rows = Array.from({ length: 66 }, (_, i) => ({
    sampleId: 'SC-' + i,
    reply: '每天营业',
    ontologyTags: [label],
  }))
  await upload(a, rows)
  const { report } = await post<{ report: EvidenceReport }>('/evidence/sessions', { run: a, sessionId })
  const turnId = report.a.find((s) => s.local)?.local
  expect(turnId).toBeTruthy()
  await upload(a, [{ sessionId, turnId, sampleId, ontologyTags: [label] }])
  const importB = () =>
    upload(
      b,
      [...rows, { sampleId }].map((r) => ({ sampleId: r.sampleId, reply: '已经过期 ' + query })),
    )
  const other = await importB()
  const addThird = () => upload('第三批次', [{ sampleId, reply: '新的批次' }])
  const tags: TagReport = await (
    await page.request.get(api + '/evidence/ontology?' + new URLSearchParams({ run: a }))
  ).json()
  const node = tags.nodes.find((n) => n.name === label)!
  await post('/evidence/ontology', {
    run: a,
    runRevision: tags.runRevision,
    label,
    revision: null,
    action: 'confirm',
    nodeId: node.id,
    nodeRevision: node.revision,
  })
  const replaceB = async () => {
    await post('/evidence/remove', { run: b, revision: other.revision })
    expect((await importB()).id).not.toBe(other.id)
  }
  const ignoreLabel = async () => {
    const latest: TagReport = await (
      await page.request.get(api + '/evidence/ontology?' + new URLSearchParams({ run: a }))
    ).json()
    await post('/evidence/ontology', {
      run: a,
      runRevision: latest.runRevision,
      label,
      revision: latest.groups.find((g) => g.label === label)!.revision,
      action: 'ignore',
    })
  }
  const checkPrivate = async () => {
    const persisted = await page.evaluate(() =>
      JSON.stringify([location.href, history.state, localStorage, sessionStorage]),
    )
    expect(persisted).not.toContain(query)
  }
  const entry = page.locator('.er-bar').getByRole('button', { name: '规则样本对比' })
  const hub = page.getByRole('dialog', { name: '规则样本对比' })
  const rule = hub.getByLabel('选择对比规则')
  const scope = hub.getByLabel('复核范围')
  const entity = hub.getByLabel('按本体实体筛选')
  const status = hub.getByLabel('本体标签状态')
  const search = hub.getByRole('searchbox')
  const regression = hub.getByRole('button', { name: '通过转未通过 67', exact: true })
  const range = hub.getByLabel('跳至样本范围')
  const pairs = hub.locator('.ec-pair')
  const target = pairs.filter({ has: page.getByText(sampleId, { exact: true }) })
  const left = target.locator('.ec-detail').first()
  const source = left.getByRole('button', { name: '查看轮次' })
  const turnUrl = prefix + '/studio#quality/' + turnId + '?tab=metrics'
  await page.goto(reportUrl)
  const originalOrder = async () => {
    await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue(a)
    await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue(b)
  }
  await originalOrder()
  await entry.click()
  await rule.selectOption('1')
  await entity.selectOption(node.id)
  await scope.selectOption('a')
  await status.selectOption('confirmed')
  await search.fill(query)
  await regression.click()
  await range.selectOption('2')
  await expect(pairs).toHaveCount(7)
  await target.locator('summary').click()
  await expect(left).toContainText(text)
  await checkPrivate()
  await source.click()
  await expect(page).toHaveURL(turnUrl)
  await expect(page.getByRole('dialog').locator('.tm-copy')).toHaveText(text)
  await checkPrivate()
  const restored = async () => {
    await expect(page).toHaveURL(reportUrl)
    await expect(hub).toBeVisible()
    await expect(hub.locator('.ec-rule')).toContainText('V1')
    await expect(rule).toHaveValue('1')
    await expect(search).toHaveValue(query)
    await expect(scope).toHaveValue('a')
    await expect(status).toHaveValue('confirmed')
    await expect(entity).toHaveValue(node.id)
    await expect(regression).toHaveAttribute('aria-pressed', 'true')
    await expect(range).toHaveValue('2')
    await expect(pairs).toHaveCount(7)
    await expect(hub.locator('.ec-pair[open]')).toHaveCount(1)
    await expect(target).toHaveJSProperty('open', true)
    await expect(target.locator('summary')).toBeInViewport()
    await expect(left).toContainText(text)
    await expect(left.locator('.ec-mapped .tag')).toHaveAttribute('title', node.id)
    await checkPrivate()
  }
  return {
    hub,
    entry,
    addThird,
    originalOrder,
    replaceB,
    ignoreLabel,
    reportUrl,
    turnUrl,
    checkPrivate,
    restored,
  }
}

test('查看轮次期间新增批次，返回时保留默认 A/B、规则筛选和第三页展开行，主动关闭后不再弹出', async ({
  page,
}) => {
  const { hub, entry, addThird, originalOrder, reportUrl, turnUrl, checkPrivate, restored } =
    await visitTurn(page)
  await addThird()
  await page.goBack()
  await restored()
  await page.keyboard.press('Escape')
  await expect(hub).toHaveCount(0)
  await originalOrder()
  await expect(page.getByLabel('对比批次', { exact: true }).locator('option[value="第三批次"]')).toHaveCount(
    1,
  )
  await page.goForward()
  await expect(page).toHaveURL(turnUrl)
  await page.goBack()
  await expect(page).toHaveURL(reportUrl)
  await entry.click({ trial: true })
  await expect(hub).toHaveCount(0)
  await originalOrder()
  await checkPrivate()
})

test('查看轮次期间同名重建 B 批次，原规则和外部样本编号相同也不展开旧配对', async ({ page }) => {
  const { entry, hub, replaceB, reportUrl, checkPrivate } = await visitTurn(page)
  await replaceB()
  await page.goBack()
  await expect(page).toHaveURL(reportUrl)
  await expect(page.getByRole('status').filter({ hasText: '请重新选择样本' })).toBeVisible()
  await entry.click({ trial: true })
  await expect(hub).toHaveCount(0)
  await checkPrivate()
})

test('规则重读可重试，标签已移出筛选时先提示，再按原样本定位，不写回旧处置', async ({ page }) => {
  const { hub, ignoreLabel, checkPrivate } = await visitTurn(page)
  await ignoreLabel()
  const writes: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('/api/evidence/') && r.method() !== 'GET') writes.push(r.url())
  })
  await page.route('**/api/evidence/rules', (r) => r.fulfill({ status: 503, json: { error: '稍后再试' } }), {
    times: 1,
  })
  await page.goBack()
  await page.locator('.er-bar').getByRole('button', { name: '重试' }).click()
  await expect(hub.getByLabel('选择对比规则')).toHaveValue('1')
  await expect(hub.getByLabel('本体标签状态')).toHaveValue('confirmed')
  const locate = hub.getByRole('button', { name: '清除筛选并定位' })
  await expect(locate).toBeFocused()
  await expect(hub.locator('.ec-pair')).toHaveCount(0)
  await locate.click()
  await expect(hub.getByLabel('跳至样本范围')).toHaveValue('2')
  const pair = hub.locator('.ec-pair[open]')
  await expect(pair.locator('summary')).toContainText('SC-LOCAL')
  await expect(pair.locator('.ec-detail').first()).toContainText('已忽略 1')
  await expect(pair.locator('.ec-mapped .tag')).toHaveCount(0)
  expect(writes).toEqual([])
  await checkPrivate()
})

test('窄屏从没有本体标签的指标回到工作台 B 侧，原轮关闭后可继续操作，新规则不可套用旧页码', async ({
  page,
}) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  async function post<T>(path: string, data: unknown): Promise<T> {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), path).toBe(true)
    return r.json()
  }
  const publish = (base: string | null, target: number) =>
    post<RuleHistory>('/evidence/rules/publish', {
      base,
      note: '核对工作台耗时',
      gates: [
        {
          key: 'responseMs',
          name: '回复生成耗时',
          unit: 'ms',
          layer: '生成',
          stat: 'value',
          scope: 'b',
          op: 'lte',
          minN: 1,
          target,
        },
      ],
    })
  const v1 = (await publish(null, 300)).versions[0]
  const text = '请问你们几点营业？'
  const { id: sessionId } = await post<{ id: string }>('/sessions', { agentId: 'mia', channel: 'chat' })
  await post('/sessions/' + sessionId + '/messages', { text })
  const { report } = await post<{ report: EvidenceReport }>('/evidence/sessions', { run: '回放', sessionId })
  const turnId = report.a[0].local!
  await post('/evidence/import', {
    run: '外部',
    rows: [{ sessionId, turnId, reply: '请先核对门店和营业时间。'.repeat(24), responseMs: 120 }],
  })
  const url = prefix + '/studio#evaluations?tab=evidence'
  await page.goto(url)
  await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue('回放')
  await page.getByRole('button', { name: '交换基准与对比' }).click()
  await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue('回放')
  await page.setViewportSize({ width: 320, height: 568 })
  await page.locator('.er-bar').getByRole('button', { name: '规则样本对比' }).click()
  const hub = page.getByRole('dialog', { name: '规则样本对比' })
  const jump = hub.getByRole('button', { name: '查看轮次', exact: true })
  await hub.locator('.ec-pair summary').click()
  await expect(hub.locator('.ec-detail')).toHaveCount(2)
  await expect(jump).toHaveCount(1)
  await jump.click()
  await expect(page.locator('.tm-copy')).toHaveText(text)
  await page.keyboard.press('Escape')
  await expect(page).toHaveURL(url)
  await expect(hub.locator('.ec-pair[open]')).toHaveCount(1)
  await expect(hub.locator('.ec-detail').last()).toContainText('刚查看的原轮')
  await expect(jump).toBeInViewport()
  await expect(jump).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('.tm-copy')).toHaveText(text)
  await publish(v1.id, 400)
  await page.goBack()
  await expect(page.locator('.er-bar [role=status]')).toContainText('请重新选择样本')
  await expect(hub).toHaveCount(0)
})
