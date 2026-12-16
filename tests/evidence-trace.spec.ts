import { test, expect, type Page } from '@playwright/test'
import type { EvidenceReport } from '../evidence'
import type { TagReport } from '../evidenceOntology'
import type { Ontology } from '../ontology'
import { newWorkspace } from './commitFixture'

async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const endpoint = api + '/evidence/ontology'
  const tracePath = endpoint + '/trace'
  async function post<T>(path: string, data: unknown): Promise<T> {
    const response = await page.request.post(path, { data })
    expect(response.ok(), await response.text()).toBeTruthy()
    return response.json()
  }
  const read = async (): Promise<TagReport> =>
    (await page.request.get(endpoint + '?run=alpha&other=beta')).json()
  const graph = await post<Ontology>(api + '/knowledge/ontology/nodes', { name: '青柠', type: 'product' })
  const product = graph.nodes.find((n) => n.name === '青柠' && n.type === 'product')!
  const upload = (data: unknown) => post<{ report: EvidenceReport }>(api + '/evidence/import', data)
  const rows = [
    { sampleId: 's-1', userText: '青柠的保修范围', ontologyTags: ['青柠', '售后'] },
    { sampleId: 's-2', userText: '仅第二个样本', ontologyTags: ['青柠'] },
  ]
  await upload({ run: 'alpha', rows })
  const { report } = await upload({ run: 'beta', rows })
  const [first, second] = rows.map((r) => report.a.find((s) => s.data.sampleId === r.sampleId)!.id)
  async function decide(sampleId?: string) {
    const data = await read()
    const g = data.groups.find((g) => g.label === '青柠' && g.run === 'beta')!
    await post(endpoint, {
      run: 'beta',
      label: g.label,
      revision: g.revision,
      runRevision: data.otherRevision,
      ...(sampleId
        ? { sampleId, action: 'ignore' }
        : {
            action: 'confirm',
            nodeId: product.id,
            nodeRevision: data.nodes.find((n) => n.id === product.id)!.revision,
          }),
    })
  }
  await decide()
  await decide(second)
  await upload({ run: 'beta', content: 'sampleId,reply,responseMs\ns-1,只来自对比批次的补录,0' })
  const requests: URLSearchParams[] = []
  page.on('request', (r) => {
    const url = new URL(r.url())
    if (url.pathname === tracePath) requests.push(url.searchParams)
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  await page.getByLabel('基准批次', { exact: true }).selectOption('alpha')
  await page.getByLabel('对比批次', { exact: true }).selectOption('beta')
  await button('本体标签').click()
  await page
    .locator('.eo-item')
    .filter({ has: page.locator('.eo-b'), hasText: '青柠' })
    .click()
  const open = async (side: 'A' | 'B', sid = 's-1') => {
    const pair = page.locator('.eo-pair').filter({ has: page.getByText(sid, { exact: true }) })
    await pair
      .locator('.eo-sides > div')
      .nth(side === 'A' ? 0 : 1)
      .getByRole('button', { name: '单样本复核' })
      .click()
  }
  const dialog = page.getByRole('dialog')
  const trace = dialog.locator('.eo-trace')
  const fields = trace.locator('.eo-trace-field')
  const events = trace.locator('.eo-trace-event')
  return {
    button,
    trace,
    open,
    fields,
    events,
    dialog,
    requests,
    first,
    second,
    product,
    upload,
    decide,
    read,
    tracePath,
  }
}

test('复核依据按需读取当前侧补录值、字段来源与复核人，不混入同名样本或其他例外', async ({ page }) => {
  const { button, trace, open, fields, events, dialog, requests, first, second, product, read } =
    await setup(page)
  const state = await read()
  expect(requests).toHaveLength(0)
  await open('B')
  await expect(trace).toContainText('样本有补录字段')
  expect(Object.fromEntries(requests.at(-1)!)).toEqual({
    run: 'beta',
    sampleId: first,
    label: '青柠',
    runRevision: state.otherRevision,
    revision: state.groups.find((g) => g.run === 'beta' && g.label === '青柠')!.revision,
  })
  await expect(fields).toHaveCount(2)
  const reply = fields.filter({ hasText: '实际回复' })
  await expect(reply).toContainText('只来自对比批次的补录')
  await expect(reply).toContainText('CSV')
  await expect(fields.filter({ hasText: '回复生成耗时' })).toContainText('0 ms')
  await button('字段来源').click()
  await expect(fields.filter({ hasText: '青柠的保修范围' })).toContainText('JSON')
  await button('复核轨迹').click()
  await expect(events).toHaveCount(1)
  await expect(events).toContainText('admin')
  await expect(events).toContainText('批次默认值 · 确认映射')
  await expect(events).toContainText(product.id)
  await dialog.getByRole('button', { name: '仅此样本忽略' }).click()
  await expect(dialog).toHaveCount(0)
  await open('B')
  await button('复核轨迹').click()
  await expect(events).toHaveCount(2)
  await expect(events.first()).toContainText('单样本 · 忽略标签')
  await page.keyboard.press('Escape')
  await open('B', 's-2')
  await expect(trace).toContainText('复核结果有效')
  expect(requests.at(-1)?.get('sampleId')).toBe(second)
  await button('字段来源').click()
  await expect(trace).toContainText('仅第二个样本')
  await expect(trace).not.toContainText('只来自对比批次的补录')
  await page.keyboard.press('Escape')
  await open('A')
  await expect(trace).toContainText('尚未处置')
  expect(requests.at(-1)?.get('runRevision')).toBe(state.runRevision)
  expect(requests.at(-1)?.get('revision')).toBe('none')
  await button('字段来源').click()
  await expect(trace).not.toContainText('只来自对比批次的补录')
  await page.keyboard.press('Escape')
  await button('外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await page
    .locator('.eo-pair')
    .filter({ hasText: 's-1' })
    .locator('.eo-sides > div')
    .last()
    .getByRole('button', { name: 'Review sample' })
    .click()
  await button('Field sources').click()
  await expect(fields.filter({ hasText: 'Actual reply' })).toContainText('CSV')
  const fits = () => dialog.evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(await fits()).toBeLessThanOrEqual(1)
  await button('Review history').click()
  await expect(events.first()).toContainText('This sample')
  expect(await fits()).toBeLessThanOrEqual(1)
})

test('追加同名标签时只归因本次补录的位置，否值不作空值处理', async ({ page }) => {
  const { button, trace, fields, open, upload } = await setup(page)
  const item = page.locator('.eo-item').filter({ has: page.locator('.eo-b'), hasText: '售后' })
  await item.click()
  await button('忽略标签').click()
  await expect(item).toContainText('已忽略')
  await upload({ run: 'beta', content: 'sampleId\tontologyTags\tsuccess\ns-2\t青柠|售后\tfalse' })
  await button('刷新标签').click()
  await button('刷新批次').click()
  await item.click()
  await open('B', 's-2')
  await expect(trace).toContainText('此样本新增了该标签')
  const tags = fields.filter({ hasText: '本体标签' })
  await expect(tags.locator('span')).toHaveText('售后')
  await expect(tags).toContainText('TSV')
  await expect(fields.filter({ hasText: '业务是否成功' }).locator('span')).toHaveText('否')
  await button('字段来源').click()
  await expect(tags).toHaveCount(2)
  await expect(tags.filter({ hasText: 'JSON' }).locator('span')).toHaveText('青柠')
})

test('切换标签使旧复核依据失效，网络故障可重试，已变化的复核版本不展示旧轨迹', async ({ page }) => {
  const { button, trace, dialog, open, tracePath, decide, first } = await setup(page)
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  let started!: () => void
  const arrived = new Promise<void>((resolve) => {
    started = resolve
  })
  const pattern = '**' + tracePath + '?*'
  await page.route(
    pattern,
    async (route) => {
      const res = await route.fetch()
      started()
      await hold
      await route.fulfill({ response: res }).catch(() => {})
    },
    { times: 1 },
  )
  await open('B')
  await arrived
  const select = dialog.getByLabel('复核标签')
  await expect(trace).toContainText('正在读取复核依据')
  await page.route(pattern, (route) => route.abort(), { times: 1 })
  await select.selectOption('售后')
  await expect(trace).toContainText('复核依据加载失败')
  await button('重新读取').click()
  await expect(trace).toContainText('尚未处置')
  release()
  await button('复核轨迹').click()
  await expect(trace).toContainText('暂无可追溯的复核记录')
  await decide(first)
  const conflict = page.waitForResponse((r) => new URL(r.url()).pathname === tracePath && r.status() === 409)
  await select.selectOption('青柠')
  await conflict
  await expect(trace).toContainText('复核依据已过期')
  await expect(trace).not.toContainText(/样本有补录字段|尚未处置|admin/)
  await page.keyboard.press('Escape')
  await button('刷新标签').click()
  await open('B')
  await expect(trace).toContainText('复核结果有效')
})

test('沿用默认值仅确认当前样本和标签，无例外，分别记录采用映射和忽略并跟随后续批次调整', async ({ page }) => {
  const { button, trace, events, dialog, open, first, second, product, read, upload } = await setup(page)
  const item = (label: string) =>
    page.locator('.eo-item').filter({ has: page.locator('.eo-b'), hasText: label })
  const action = button('此样本沿用默认值')
  const group = async (label: string) =>
    (await read()).groups.find((g) => g.label === label && g.run === 'beta')!
  await item('售后').click()
  await button('忽略标签').click()
  await expect(item('售后')).toContainText('已忽略')
  const { report } = await upload({
    run: 'beta',
    rows: ['s-3', 's-4'].map((sampleId) => ({
      sampleId,
      userText: '新增 ' + sampleId,
      ontologyTags: ['青柠', '售后'],
    })),
  })
  const [third, fourth] = ['s-3', 's-4'].map((key) => report.a.find((s) => s.data.sampleId === key)!.id)
  await button('刷新标签').click()
  await button('刷新批次').click()
  await item('青柠').click()
  await open('B', 's-2')
  await expect(dialog.locator('.eo-decision')).toContainText('样本例外')
  await expect(action).toHaveCount(0)
  await page.keyboard.press('Escape')

  const accept = async (label: string) => {
    const original = await group(label)
    const request = page.waitForRequest(
      (r) => r.method() === 'POST' && r.url().endsWith('/evidence/ontology'),
    )
    await action.click()
    await expect(dialog).toHaveCount(0)
    expect((await request).postDataJSON()).toEqual({
      action: 'accept',
      label,
      sampleId: third,
      run: 'beta',
      runRevision: report.run.revision,
      revision: original.revision,
    })
    const next = await group(label)
    expect(next.revision).not.toBe(original.revision)
    expect(next.overrides ?? []).toEqual(original.overrides ?? [])
    expect(new Set(next.pendingSampleIds)).toEqual(
      new Set(original.pendingSampleIds!.filter((id) => id !== third)),
    )
  }
  await open('B', 's-3')
  await expect(trace).toContainText('新增样本')
  await expect(dialog).toContainText('沿用映射，后续跟随批次调整')
  await dialog.getByLabel('映射实体', { exact: true }).selectOption(product.id)
  await accept('青柠')
  const updated = await group('青柠')
  expect(new Set(updated.pendingSampleIds)).toEqual(new Set([first, fourth]))
  expect(updated.overrides?.map((o) => o.sampleId)).toEqual([second])
  await open('B', 's-3')
  await expect(dialog.locator('.eo-decision')).toContainText('跟随批次')
  await expect(action).toHaveCount(0)
  await button('复核轨迹').click()
  await expect(events.first()).toContainText('单样本 · 沿用默认映射')
  await expect(events.first()).toContainText(product.id)

  await dialog.getByLabel('复核标签').selectOption('售后')
  await expect(dialog).toContainText('沿用忽略，后续跟随批次调整')
  await page.setViewportSize({ width: 320, height: 568 })
  await expect(action).toBeVisible()
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await accept('售后')
  await item('售后').click()
  await open('B', 's-3')
  await button('复核轨迹').click()
  await expect(events.first()).toContainText('单样本 · 沿用默认忽略')
  await expect(events.first()).not.toContainText(product.id)
  await page.keyboard.press('Escape')

  await item('青柠').click()
  await button('撤销处置').click()
  await button('忽略标签').click()
  await expect(item('青柠')).toContainText('已忽略')
  await open('B', 's-3')
  const decision = dialog.locator('.eo-decision')
  await expect(decision).toContainText('已忽略')
  await expect(decision).toContainText('跟随批次')
  await expect(action).toHaveCount(0)
})
