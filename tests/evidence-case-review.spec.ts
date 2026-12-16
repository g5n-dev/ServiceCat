import { randomUUID } from 'node:crypto'
import { expect, test, type Page, type Locator } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { EvidenceReport } from '../evidence'
import type { TagReport } from '../evidenceOntology'
import type { Ontology } from '../ontology'

async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const path = '/evidence/ontology'
  const a = '原版'
  const b = '新版'
  async function post<T>(route: string, data: unknown): Promise<T> {
    const response = await page.request.post(api + route, { data })
    expect(response.ok(), await response.text()).toBeTruthy()
    return response.json()
  }
  async function read(): Promise<TagReport> {
    return (await page.request.get(api + path + '?' + new URLSearchParams({ run: a, other: b }))).json()
  }
  await post('/knowledge/ontology/nodes', { name: '青柠', type: 'product' })
  const graph = await post<Ontology>('/knowledge/ontology/nodes', { name: '产品升级', type: 'concept' })
  const fruit = graph.nodes.find((n) => n.name === '青柠')!
  const upgrade = graph.nodes.find((n) => n.name === '产品升级')!
  await post('/evidence/rules/publish', {
    base: null,
    note: '核对时限和配对指标',
    checks: [{ id: randomUUID(), name: '到账时限', type: 'includes', value: '今天' }],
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
  async function upload(run: string) {
    const rows = Array.from({ length: 34 }, (_, i) => ({
      sampleId: i < 30 ? 'pair-' + (i + 1) : 'control-' + (i + 1),
      userText: run + ' 订单 ' + (i + 1),
      reply: run === b && i < 28 ? '明天' : '今天',
      expectedReply: '今天',
      ...(i > 0 && { ontologyTags: run === a && i === 23 ? ['青柠', '升级'] : ['青柠'] }),
    }))
    const { report } = await post<{ report: EvidenceReport }>('/evidence/import', { run, rows })
    return report.a.find((s) => s.data.sampleId === 'pair-23')!.id
  }
  const left = await upload(a)
  const right = await upload(b)
  const data = await read()
  await post(path, {
    run: b,
    label: '青柠',
    revision: null,
    runRevision: data.otherRevision,
    action: 'confirm',
    nodeId: fruit.id,
    nodeRevision: data.nodes.find((n) => n.id === fruit.id)!.revision,
  })
  await post('/evidence/import', { run: b, rows: [{ sampleId: 'pair-23', responseMs: 72 }] })
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  await page.getByLabel('基准批次', { exact: true }).selectOption(a)
  await page.getByLabel('对比批次', { exact: true }).selectOption(b)
  const hub = page.locator('dialog:has(.ec-hub)')
  const cases = hub.locator('.ec-pair')
  const pair = (n: number) => cases.filter({ has: page.getByText('pair-' + n, { exact: true }) })
  const side = (n: number, s: 'A' | 'B') =>
    pair(n)
      .locator('.ec-detail')
      .nth(s === 'A' ? 0 : 1)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const open = async () => {
    await page.locator('.er-bar').getByRole('button', { name: '规则样本对比' }).click()
    await expect(hub.getByLabel('按本体实体筛选')).toBeVisible()
  }
  const review = (n: number, s: 'A' | 'B') =>
    side(n, s).getByRole('button', { name: '单样本复核', exact: true })
  const dialog = page.getByRole('dialog', { name: '单样本复核', exact: true })
  return {
    a,
    b,
    read,
    post,
    path,
    api,
    fruit,
    upgrade,
    button,
    hub,
    cases,
    pair,
    side,
    open,
    review,
    dialog,
    left,
    right,
  }
}

test('已发布门槛内原位复核两侧，保留规则、搜索、退步筛选及展开滚动，实体变化不改变完整批次门槛', async ({
  page,
}) => {
  const {
    a,
    b,
    hub,
    cases,
    pair,
    side,
    review,
    button,
    open,
    dialog,
    api,
    path,
    read,
    left,
    right,
    fruit,
    upgrade,
  } = await setup(page)
  const samples: Record<string, string>[] = []
  let refreshed = 0
  const writes: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname === api + path + '/sample') samples.push(Object.fromEntries(url.searchParams))
    if (url.pathname === api + path && url.searchParams.get('view') === 'confirmed') refreshed++
    if (request.method() === 'POST' && url.pathname.startsWith(api + '/evidence/'))
      writes.push(url.pathname + url.search)
  })
  await open()
  const rule = hub.getByLabel('选择对比规则')
  const search = hub.getByRole('searchbox')
  const entity = hub.getByLabel('按本体实体筛选')
  await rule.selectOption('1')
  const metric = hub.locator('.ec-banner')
  await expect(metric).toContainText('n=34')
  const verdict = (await metric.textContent())!
  await search.fill('pair-')
  const worse = hub.getByRole('button', { name: '指标退步 28', exact: true })
  await worse.click()
  await expect(cases).toHaveCount(20)
  await pair(1).locator('summary').click()
  await expect(pair(1).locator('.ec-detail')).toHaveCount(2)
  await expect(pair(1).getByRole('button', { name: '单样本复核' })).toHaveCount(0)
  await hub.getByRole('button', { name: /加载更多/ }).click()
  await expect(cases).toHaveCount(28)
  await pair(23).locator('summary').click()
  await expect(review(23, 'B')).toBeVisible()
  expect(samples).toHaveLength(0)
  const scroll = () => hub.evaluate((el) => el.scrollTop)
  const state = await read()
  async function checkSide(which: 'A' | 'B', submit: string, id: string) {
    const trigger = review(23, which)
    await trigger.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    const position = await scroll()
    expect(position).toBeGreaterThan(500)
    const count = refreshed
    const before = samples.length
    await trigger.click()
    const isB = which === 'B'
    await expect(dialog).toContainText((isB ? b : a) + ' 订单 23')
    expect(samples).toHaveLength(before + 1)
    expect(samples.at(-1)).toEqual({
      sampleId: isB ? right : left,
      run: isB ? b : a,
      runRevision: isB ? state.otherRevision : state.runRevision,
    })
    if (!isB) await dialog.getByLabel('映射实体', { exact: true }).selectOption(id)
    await dialog.getByRole('button', { name: submit, exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(side(23, which).locator('.ec-mapped .tag')).toHaveAttribute('title', id)
    await expect.poll(() => refreshed).toBe(count + 1)
    await expect(rule).toHaveValue('1')
    await expect(search).toHaveValue('pair-')
    await expect(worse).toHaveAttribute('aria-pressed', 'true')
    await expect(cases).toHaveCount(28)
    await expect(hub.locator('.ec-pair[open]')).toHaveCount(2)
    await expect(metric).toHaveText(verdict)
    await expect.poll(async () => Math.abs((await scroll()) - position)).toBeLessThan(5)
  }
  await checkSide('B', '此样本沿用默认值', fruit.id)
  await expect(side(23, 'A').locator('.ec-mapped')).toHaveCount(0)
  await checkSide('A', '确认映射', upgrade.id)
  await expect(side(23, 'B').locator('.ec-mapped')).toContainText('青柠')
  expect(writes).toEqual([api + path + '?view=sample', api + path + '?view=sample'])
  const updated = await read()
  const group = updated.groups.find((g) => g.run === a && g.label === '青柠')!
  expect(group.overrides).toMatchObject([{ sampleId: left, nodeId: upgrade.id }])
  expect(updated.groups.find((g) => g.run === b)?.overrides ?? []).toHaveLength(0)
  await entity.selectOption(upgrade.id)
  await expect(cases).toHaveCount(1)
  await expect(metric).toHaveText(verdict)
  await review(23, 'A').click()
  await button('仅此样本忽略').click()
  await expect(dialog).toHaveCount(0)
  await expect(hub).toContainText('此样本已不符合当前筛选。')
  await expect(entity).toHaveValue(upgrade.id)
  await expect(cases).toHaveCount(0)
  await button('清除筛选并定位').click()
  await expect(pair(23).locator('summary')).toBeInViewport()
  await expect(side(23, 'A').locator('.ec-mapped')).toHaveCount(0)
  await expect(side(23, 'B').locator('.ec-mapped')).toContainText('青柠')
  await expect(metric).toHaveText(verdict)
})

test('英文窄屏从未发布草稿打开第三层复核，逐层 Escape 保留草稿与展开状态', async ({ page }) => {
  const { button, hub, pair, side, read } = await setup(page)
  const before = await read()
  await button('外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await page.locator('[data-edit-rules]').click()
  const editor = page.getByRole('dialog', { name: 'Evaluation rules', exact: true })
  const draft = editor.getByLabel('Check criteria', { exact: true })
  await draft.fill('明天下午')
  await editor.getByRole('button', { name: '到账时限', exact: true }).click()
  await expect(hub.locator('.ec-rule')).toContainText('Draft preview')
  await hub.getByRole('searchbox').fill('pair-23')
  await pair(23).locator('summary').click()
  const open = side(23, 'B').getByRole('button', { name: 'Review sample', exact: true })
  await open.click()
  const review = page.getByRole('dialog', { name: 'Review sample', exact: true })
  await expect(review).toContainText('新版 订单 23')
  await expect(review.getByRole('button', { name: 'Use default for this sample' })).toBeVisible()
  const overflow = (el: Locator) => el.evaluate((x) => x.scrollWidth - x.clientWidth)
  expect(await overflow(review)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await expect(review).toHaveCount(0)
  await expect(open).toBeVisible()
  await expect(hub.getByRole('searchbox')).toHaveValue('pair-23')
  expect(await overflow(hub)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await expect(draft).toHaveValue('明天下午')
  expect((await read()).groups).toEqual(before.groups)
})

test('同标签并发复核拦截过期提交，重新读取保留原标签，批次变化后拒绝覆盖', async ({ page }) => {
  const { a, read, post, path, hub, pair, review, open, dialog, upgrade } = await setup(page)
  await open()
  await hub.getByRole('searchbox').fill('pair-24')
  await pair(24).locator('summary').click()
  await review(24, 'A').click()
  const label = dialog.getByLabel('复核标签')
  await label.selectOption('升级')
  const pick = dialog.getByLabel('映射实体', { exact: true })
  await pick.selectOption(upgrade.id)
  const state = await read()
  await post(path, {
    run: a,
    runRevision: state.runRevision,
    label: '升级',
    revision: null,
    action: 'ignore',
  })
  const concurrent = await read()
  const submit = dialog.getByRole('button', { name: '确认映射', exact: true })
  const retry = dialog.getByRole('button', { name: '重新读取', exact: true })
  await submit.click()
  await expect(dialog).toContainText('标签或批次已变化，本次未提交。')
  await retry.click()
  await expect(dialog.locator('.eo-decision')).toContainText('已忽略')
  await expect(label).toHaveValue('升级')
  await expect(pick).toHaveValue('')
  await pick.selectOption(upgrade.id)
  await post('/evidence/import', { run: a, rows: [{ sampleId: 'extra', ontologyTags: '青柠' }] })
  await submit.click()
  await expect(dialog).toContainText('标签或批次已变化，本次未提交。')
  await retry.click()
  await expect(dialog).toContainText('批次已变化，请重新加载评测结果。')
  await expect(submit).toHaveCount(0)
  expect((await read()).groups.find((g) => g.run === a && g.label === '升级')).toEqual(
    concurrent.groups.find((g) => g.run === a && g.label === '升级'),
  )
  await page.keyboard.press('Escape')
  await expect(hub.getByRole('searchbox')).toHaveValue('pair-24')
})

test('样本详情首次断网可重试，等待中关闭改审另一侧，旧响应不污染新弹窗', async ({ page }) => {
  const { api, path, open, hub, pair, review, dialog, upgrade, left, right } = await setup(page)
  await open()
  await hub.getByRole('searchbox').fill('pair-23')
  await pair(23).locator('summary').click()
  const pattern = '**' + api + path + '/sample?*'
  await page.route(pattern, (route) => route.abort(), { times: 1 })
  await review(23, 'B').click()
  const retry = dialog.getByRole('button', { name: '重新读取', exact: true })
  await expect(retry).toBeVisible()
  await expect(dialog.getByLabel('映射实体', { exact: true })).toHaveCount(0)
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  let ready!: (sampleId: string | null) => void
  const captured = new Promise<string | null>((resolve) => {
    ready = resolve
  })
  await page.route(
    pattern,
    async (route) => {
      const response = await route.fetch()
      ready(new URL(route.request().url()).searchParams.get('sampleId'))
      await hold
      await route.fulfill({ response }).catch(() => {})
    },
    { times: 1 },
  )
  await retry.click()
  try {
    expect(await captured).toBe(right)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await review(23, 'A').click()
    await expect(dialog).toContainText('原版 订单 23')
  } finally {
    release()
  }
  await expect(dialog.locator('.eo-trace')).toContainText('尚未处置')
  await expect(dialog.getByRole('button', { name: '此样本沿用默认值' })).toHaveCount(0)
  await dialog.getByLabel('映射实体', { exact: true }).selectOption(upgrade.id)
  const write = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === api + path)
  await dialog.getByRole('button', { name: '确认映射', exact: true }).click()
  expect((await write).postDataJSON()).toMatchObject({ sampleId: left, run: '原版', nodeId: upgrade.id })
  await expect(dialog).toHaveCount(0)
  await expect(pair(23).locator('.ec-detail').first().locator('.ec-mapped')).toContainText('产品升级')
  await expect(pair(23).locator('.ec-detail').last().locator('.ec-mapped')).toHaveCount(0)
})

for (const fault of ['断线', '代理返回 502']) {
  test(
    '单样本沿用已写入但回执丢失时重新读取核实，返回后刷新徽标，不重放写入 · ' + fault,
    async ({ page }) => {
      const { api, path, open, hub, pair, review, dialog, fruit, side } = await setup(page)
      await open()
      await hub.getByRole('searchbox').fill('pair-23')
      await pair(23).locator('summary').click()
      await review(23, 'B').click()
      let writes = 0
      page.on('request', (r) => {
        if (r.method() === 'POST' && new URL(r.url()).pathname === api + path) writes++
      })
      await page.route(
        '**' + api + path + '?view=sample',
        async (route) => {
          const response = await route.fetch()
          expect(response.ok()).toBeTruthy()
          if (fault === '断线') await route.abort()
          else await route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad Gateway' })
        },
        { times: 1 },
      )
      await dialog.getByRole('button', { name: '此样本沿用默认值' }).click()
      await expect(dialog).toContainText('提交结果尚未确认，请重新读取后核对。')
      await dialog.getByRole('button', { name: '重新读取' }).click()
      await expect(dialog.locator('.eo-decision')).toContainText('跟随批次')
      await expect(dialog.getByRole('button', { name: '此样本沿用默认值' })).toHaveCount(0)
      await dialog.getByRole('button', { name: '复核轨迹' }).click()
      await expect(dialog.locator('.eo-trace-event').first()).toContainText('沿用默认映射')
      await page.keyboard.press('Escape')
      await expect(side(23, 'B').locator('.ec-mapped .tag')).toHaveAttribute('title', fruit.id)
      expect(writes).toBe(1)
    },
  )
}

test('当前标签工作区和规则对比同步，实体索引刷新断网仍能重试，不重复提交', async ({ page }) => {
  const { api, path, button, open, hub, pair, review, dialog, side, fruit, a, read, left, post } =
    await setup(page)
  // A already matches the filter, while B still needs the incremental review.
  const data = await read()
  await post(path, {
    run: a,
    label: '青柠',
    runRevision: data.runRevision,
    revision: null,
    sampleId: left,
    action: 'confirm',
    nodeId: fruit.id,
    nodeRevision: data.nodes.find((n) => n.id === fruit.id)!.revision,
  })
  await button('本体标签').click()
  const overview = page.locator('.eo-top')
  await expect(overview).toContainText('增量待复核 1 条样本')
  await open()
  const filter = hub.getByLabel('按本体实体筛选')
  await filter.selectOption(fruit.id)
  await hub.getByRole('searchbox').fill('pair-23')
  await pair(23).locator('summary').click()
  await expect(side(23, 'A').locator('.ec-mapped .tag')).toHaveAttribute('title', fruit.id)
  await expect(side(23, 'B').locator('.ec-mapped')).toHaveCount(0)
  await review(23, 'B').click()
  let writes = 0
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === api + path) writes++
  })
  await page.route(
    (url) => url.pathname === api + path && url.searchParams.get('view') === 'confirmed',
    (r) => r.abort(),
    { times: 1 },
  )
  await dialog.getByRole('button', { name: '此样本沿用默认值' }).click()
  await expect(hub.locator('.ec-entities [role=alert]')).toBeVisible()
  await expect(side(23, 'B').locator('.ec-mapped .tag')).toHaveAttribute('title', fruit.id)
  await expect(filter).toHaveValue(fruit.id)
  await hub.getByRole('searchbox').fill('pair-1')
  await expect(pair(10)).toHaveCount(1)
  await expect(pair(1)).toHaveCount(0)
  await filter.selectOption('')
  await expect(pair(1)).toHaveCount(1)
  await hub.getByRole('searchbox').fill('pair-23')
  await hub.getByRole('button', { name: '重试', exact: true }).click()
  await expect(hub.locator('.ec-entities [role=alert]')).toHaveCount(0)
  await expect(filter).toHaveValue('')
  await expect(hub.getByLabel('按本体实体筛选')).toBeVisible()
  await expect(hub.getByRole('searchbox')).toHaveValue('pair-23')
  await page.keyboard.press('Escape')
  await expect(overview).toBeVisible()
  await expect(overview).not.toContainText('增量待复核')
  expect(writes).toBe(1)
})

test('数据变化可在对比中显式刷新同一对批次，保留草稿、搜索和选择的规则，旧结论不混入', async ({ page }) => {
  const { b, hub, pair, post, dialog, review } = await setup(page)
  await page.locator('[data-edit-rules]').click()
  const editor = page.getByRole('dialog', { name: '评测规则', exact: true })
  const draft = editor.getByLabel('检查内容', { exact: true })
  await draft.fill('后天')
  await editor.getByRole('button', { name: '到账时限', exact: true }).click()
  await hub.getByLabel('选择对比规则').selectOption('1')
  await hub.getByRole('searchbox').fill('pair-23')
  await pair(23).locator('summary').click()
  await post('/evidence/import', {
    run: b,
    rows: [
      { sampleId: 'pair-23', ontologyTags: '变更后标签' },
      { sampleId: 'extra', reply: '明天' },
    ],
  })
  await review(23, 'B').click()
  await expect(dialog).toContainText('批次已变化，请重新加载评测结果。')
  await dialog.getByRole('button', { name: '刷新批次' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(hub.getByLabel('选择对比规则')).toHaveValue('1')
  await expect(hub.getByRole('searchbox')).toHaveValue('pair-23')
  await pair(23).locator('summary').click()
  await review(23, 'B').click()
  await expect(dialog.getByLabel('复核标签')).toContainText('变更后标签')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(draft).toHaveValue('后天')
  await expect(page.locator('.ev-select select').last().locator('option:checked')).toContainText('35 条样本')
})

test('候选实体选中后被删除，提交返回 409，重新读取剔除失效候选并可改选', async ({ page }) => {
  const { api, path, hub, open, pair, side, review, dialog, upgrade, fruit, read } = await setup(page)
  await open()
  await hub.getByRole('searchbox').fill('pair-23')
  await pair(23).locator('summary').click()
  await review(23, 'A').click()
  const select = dialog.getByLabel('映射实体', { exact: true })
  await select.selectOption(upgrade.id)
  const removed = await page.request.delete(api + '/knowledge/ontology/nodes/' + upgrade.id, {
    data: { revision: upgrade.revision },
  })
  expect(removed.ok(), await removed.text()).toBeTruthy()
  const conflict = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith(api + path + '?view=sample'),
  )
  const confirm = dialog.getByRole('button', { name: '确认映射', exact: true })
  await confirm.click()
  expect((await conflict).status()).toBe(409)
  await expect(dialog).toContainText('标签或批次已变化，本次未提交。')
  await dialog.getByRole('button', { name: '重新读取', exact: true }).click()
  await expect(select).toHaveValue('')
  await expect(select.locator('option[value="' + upgrade.id + '"]')).toHaveCount(0)
  await expect(confirm).toBeDisabled()
  expect((await read()).groups.flatMap((g) => g.overrides ?? [])).toHaveLength(0)
  await select.selectOption(fruit.id)
  await confirm.click()
  await expect(dialog).toHaveCount(0)
  await expect(side(23, 'A').locator('.ec-mapped .tag')).toHaveAttribute('title', fruit.id)
})
