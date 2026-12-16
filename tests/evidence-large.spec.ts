import { expect, test, type Page } from '@playwright/test'
import type { EvidenceReport } from '../evidence'
import type { ConfirmedTags, ReviewedTags, TagGroup, TagReport } from '../evidenceOntology'
import type { Ontology } from '../ontology'
import { newWorkspace } from './commitFixture'

const code = (n: number) => 'SC-' + String(n).padStart(4, '0')
const label = '青柠耳机'
const a = '原版'
const b = '候选'

async function prepare(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const ontology = api + '/evidence/ontology'
  async function request<T>(path: string, data?: unknown): Promise<T> {
    const response =
      data === undefined ? await page.request.get(path) : await page.request.post(path, { data })
    try {
      if (!response.ok())
        throw Error(path + ' ' + response.status() + ' ' + (await response.text()).slice(0, 250))
      return await response.json()
    } finally {
      await response.dispose()
    }
  }
  const graph = await request<Ontology>(api + '/knowledge/ontology/nodes', { name: label, type: 'product' })
  const product = graph.nodes.find((n) => n.name === label)!
  await request(api + '/evidence/rules/publish', {
    base: null,
    note: '核对到账回复',
    gates: [
      {
        key: 'reply',
        name: '回复文本匹配率',
        unit: '%',
        layer: '回复质检',
        stat: 'value',
        scope: 'delta',
        target: 0,
        minN: 1,
        op: 'gte',
      },
    ],
  })
  const add = (run: string, rows: unknown[]) =>
    request<{ report: EvidenceReport; added: number; updated: number }>(api + '/evidence/import', {
      run,
      rows,
    })
  const upload = async (run: string) => {
    const chunk = async (start: number) => {
      const rows = Array.from({ length: 1000 }, (_, i) => {
        const sampleId = code(i + start)
        return {
          sampleId,
          userText: run + '原话 ' + sampleId,
          reply: run === a ? '今天到账' : '明天到账',
          expectedReply: '今天到账',
          ontologyTags: [label, ...Array.from({ length: 11 }, (_, j) => run + '-' + sampleId + '-' + j)],
        }
      })
      const result = await add(run, rows)
      expect(result.added).toBe(1000)
      return result.report
    }
    await chunk(0)
    const { run: info, a: samples } = await chunk(1000)
    expect(samples).toHaveLength(2000)
    const ids = new Map(samples.map((s) => [s.data.sampleId, s.id]))
    const query = new URLSearchParams({ run, runRevision: info.revision, sampleId: ids.get(code(0))! })
    const sample = await request<TagReport>(ontology + '/sample?' + query)
    expect(sample.groups).toHaveLength(12)
    const node = sample.nodes.find((n) => n.id === product.id)!
    const decision = await request<TagGroup>(ontology, {
      run,
      runRevision: info.revision,
      label,
      revision: null,
      action: 'confirm',
      nodeId: product.id,
      nodeRevision: node.revision,
    })
    expect(decision.sampleIds).toHaveLength(2000)
    return ids
  }
  const left = await upload(a)
  const right = await upload(b)
  expect(new Set([...left.values(), ...right.values()]).size).toBe(4000)
  const amend = async (run: string, n: number, responseMs: number) => {
    const update = await add(run, [{ sampleId: code(n), responseMs }])
    expect(update.updated).toBe(1)
    return update.report.run.revision
  }
  const revision = await amend(b, 1999, 365)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const hub = page.getByRole('dialog', { name: '规则样本对比', exact: true })
  const dialog = page.getByRole('dialog', { name: '单样本复核', exact: true })
  const pairs = hub.locator('.ec-pair')
  const pair = (n: number) => pairs.filter({ has: page.getByText(code(n), { exact: true }) })
  const queue = button('连续复核')
  const scope = hub.getByLabel('复核范围')
  const status = hub.getByLabel('本体标签状态')
  const search = hub.getByRole('searchbox')
  const open = () => page.locator('.er-bar').getByRole('button', { name: '规则样本对比' }).click()
  const writes: unknown[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === ontology) writes.push(r.postDataJSON())
  })
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue(a)
  await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue(b)
  return {
    left,
    right,
    ontology,
    product,
    revision,
    request,
    amend,
    button,
    hub,
    dialog,
    pairs,
    pair,
    queue,
    scope,
    status,
    search,
    open,
    writes,
  }
}

test('满批 48000 个标签只复核 B 末项，筛选移出后回到展开行，前后翻页不把 2000 对样本挂到页面', async ({
  page,
}) => {
  const {
    right,
    ontology,
    product,
    revision,
    request,
    button,
    hub,
    dialog,
    pairs,
    pair,
    queue,
    scope,
    status,
    search,
    open,
    writes,
  } = await prepare(page)
  const readDecisions = () =>
    request<ReviewedTags>(ontology + '?' + new URLSearchParams({ run: a, other: b, view: 'reviewed' }))
  const initial = await readDecisions()
  const baseline = initial.groups.find((g) => g.run === a)!
  const candidate = initial.groups.find((g) => g.run === b)!
  expect(candidate.pendingSampleIds).toEqual([right.get(code(1999))])
  await open()
  await expect(hub.locator('.ec-banner')).toContainText('n=2000')
  await expect(queue).toHaveText('连续复核 · 44001')
  await expect(pairs).toHaveCount(20)
  await button('指标退步 2000').click()
  await search.fill(code(1999))
  await scope.selectOption('b')
  await status.selectOption('stale')
  await expect(queue).toHaveText('连续复核 · 1')
  await expect(pairs).toHaveCount(1)
  const last = pair(1999)
  await last.locator('summary').click()
  const sides = last.locator('.ec-detail')
  const mapped = '.ec-mapped .tag'
  await expect(sides.first().locator(mapped)).toHaveAttribute('title', product.id)
  await expect(sides.last().locator(mapped)).toHaveCount(0)
  await sides.last().getByRole('button', { name: '单样本复核', exact: true }).click()
  await expect(dialog).toContainText(b + '原话 ' + code(1999))
  await expect(dialog.getByLabel('复核标签')).toHaveValue(label)
  await expect(dialog.locator('.eo-trace')).toContainText('365 ms')
  await dialog.getByRole('button', { name: '此样本沿用默认值' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(hub).toContainText('此样本已不符合当前筛选。')
  await button('清除筛选并定位').click()
  await expect(last.locator('summary')).toBeInViewport()
  await expect(last).toHaveJSProperty('open', true)
  await expect(sides.last().locator(mapped)).toHaveAttribute('title', product.id)
  await expect(sides.last().locator(mapped)).toBeInViewport()
  expect(await pairs.count()).toBeLessThanOrEqual(30)
  await expect(queue).toHaveText('连续复核 · 44000')
  await expect(hub.locator('.ec-banner')).toContainText('n=2000')
  const previous = hub.getByRole('button', { name: /上一页/ })
  const next = hub.getByRole('button', { name: /下一页/ })
  const range = hub.getByLabel('跳至样本范围')
  await expect(range).toHaveValue('66')
  await expect(next).toBeDisabled()
  await previous.click()
  await expect(range).toHaveValue('65')
  await expect(pairs).toHaveCount(30)
  await expect(pair(1960)).toBeVisible()
  await expect(last).toHaveCount(0)
  await next.click()
  await expect(last).toBeVisible()
  expect(await pairs.count()).toBeLessThanOrEqual(30)
  await page.setViewportSize({ width: 320, height: 568 })
  async function firstRowInView(n: number) {
    const summary = pairs.first().locator('summary')
    await expect(summary).toContainText(code(n))
    await expect(summary).toBeInViewport()
    // IntersectionObserver counts a row behind a sticky toolbar as visible.
    await expect
      .poll(() =>
        summary.evaluate((el) => {
          const bar = el.closest('dialog')!.querySelector('.ec-pages')!
          return Math.round(el.getBoundingClientRect().top - bar.getBoundingClientRect().bottom)
        }),
      )
      .toBeGreaterThanOrEqual(0)
  }
  await range.selectOption('33')
  await expect(pairs).toHaveCount(30)
  await expect(pair(1000)).toBeVisible()
  await expect(range).toBeInViewport()
  await firstRowInView(990)
  const badges = pairs.first().locator('summary > small')
  await expect(badges).toHaveCount(2)
  expect(
    await badges.evaluateAll(([result, pending]) => {
      const a = result.getBoundingClientRect()
      const b = pending.getBoundingClientRect()
      return b.top >= a.bottom || b.left - a.right >= 6
    }),
  ).toBe(true)
  expect(await hub.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await previous.click()
  await expect(range).toHaveValue('32')
  await expect(pair(960)).toBeVisible()
  await firstRowInView(960)
  await next.click()
  await expect(range).toHaveValue('33')
  await expect(pair(1000)).toBeVisible()
  await firstRowInView(990)
  await button('返回首屏').click()
  await expect(range).toHaveValue('')
  await expect(pair(0)).toBeVisible()
  await expect(pairs).toHaveCount(20)
  await hub.getByRole('button', { name: /加载更多/ }).click()
  await expect(range).toHaveValue('0')
  await expect(pairs).toHaveCount(30)
  await expect(pair(29)).toBeVisible()
  await expect(previous).toBeDisabled()
  await next.click()
  await firstRowInView(30)
  expect(writes).toMatchObject([
    { run: b, label, action: 'accept', sampleId: right.get(code(1999)), runRevision: revision },
  ])
  const data = await request<ConfirmedTags>(
    ontology + '?' + new URLSearchParams({ run: a, other: b, view: 'confirmed', queue: '1' }),
  )
  const counts = Object.values(data.queue!)
  expect(counts).toHaveLength(4000)
  expect(counts.every((c) => c.unreviewed === 11 && c.confirmed === 1 && !c.ignored && !c.stale)).toBeTruthy()
  expect(new Set(data.nodes.find((n) => n.id === product.id)!.sampleIds).size).toBe(4000)
  const final = await readDecisions()
  expect(final.groups).toHaveLength(2)
  expect(final.groups.find((g) => g.run === a)).toEqual(baseline)
  const saved = final.groups.find((g) => g.run === b)!
  expect(saved.revision).not.toBe(candidate.revision)
  expect(saved.pendingSampleIds ?? []).toHaveLength(0)
  expect(saved.overrides ?? []).toHaveLength(0)
})

test('满批打开后关闭，交换批次并快速筛选，首次迟到的索引不得污染新报告和复核侧别', async ({ page }) => {
  const {
    left,
    ontology,
    amend,
    button,
    hub,
    dialog,
    pairs,
    pair,
    queue,
    scope,
    status,
    search,
    open,
    writes,
  } = await prepare(page)
  let release!: () => void, arrived!: (ok: boolean) => void, delivered!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const ready = new Promise<boolean>((resolve) => {
    arrived = resolve
  })
  const done = new Promise<void>((resolve) => {
    delivered = resolve
  })
  await page.route(
    (url) => url.pathname === ontology && url.searchParams.get('layout') === 'compact',
    async (route) => {
      const response = await route.fetch()
      arrived(response.ok())
      await held
      // Closing the first modal may already have cancelled its browser request.
      await route.fulfill({ response }).catch(() => {})
      delivered()
    },
    { times: 1 },
  )
  let revision: string
  try {
    await open()
    expect(await ready).toBe(true)
    await page.keyboard.press('Escape')
    await expect(hub).toHaveCount(0)
    revision = await amend(a, 1000, 978)
    await button('交换基准与对比').click()
    await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue(b)
    await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue(a)
    await open()
    await expect(hub.locator('.ec-banner')).toContainText('A · ' + b + ' B · ' + a)
    await expect(queue).toHaveText('连续复核 · 44002')
  } finally {
    release()
  }
  await done
  await status.selectOption('stale')
  await scope.selectOption('a')
  await expect(pairs).toHaveCount(1)
  await expect(pairs).toContainText(code(1999))
  await search.fill(code(1999))
  await scope.selectOption('b')
  await search.fill('SC-1')
  await search.fill(code(1000))
  await expect(pairs).toHaveCount(1)
  await expect(queue).toHaveText('连续复核 · 1')
  await pair(1000).locator('summary').click()
  const detail = page.waitForRequest((r) => new URL(r.url()).pathname === ontology + '/sample')
  await pair(1000)
    .locator('.ec-detail')
    .last()
    .getByRole('button', { name: '单样本复核', exact: true })
    .click()
  expect(Object.fromEntries(new URL((await detail).url()).searchParams)).toEqual({
    run: a,
    runRevision: revision,
    sampleId: left.get(code(1000)),
  })
  await expect(dialog).toContainText(a + '原话 ' + code(1000))
  await expect(dialog.locator('.eo-trace')).toContainText('978 ms')
  await page.keyboard.press('Escape')
  await expect(search).toHaveValue(code(1000))
  await expect(scope).toHaveValue('b')
  expect(writes).toEqual([])
})
