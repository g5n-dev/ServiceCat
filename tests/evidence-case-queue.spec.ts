import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { EvidenceReport } from '../evidence'
import type { TagReport } from '../evidenceOntology'
import type { Ontology } from '../ontology'
import { newWorkspace } from './commitFixture'

async function prepare(page: Page, mode: 'single' | 'english' | 'both' = 'both') {
  const english = mode === 'english'
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const path = '/evidence/ontology'
  const a = '基准'
  const b = '候选'
  async function post<T>(url: string, data: unknown): Promise<T> {
    const response = await page.request.post(api + url, { data })
    expect(response.ok(), await response.text()).toBe(true)
    return response.json()
  }
  async function read(): Promise<TagReport> {
    return (await page.request.get(api + path + '?' + new URLSearchParams({ run: a, other: b }))).json()
  }
  const graph = await post<Ontology>('/knowledge/ontology/nodes', { name: '青柠', type: 'product' })
  const fruit = graph.nodes.find((n) => n.name === '青柠')!
  await post('/evidence/rules/publish', {
    base: null,
    note: '到账说明',
    gates: [],
    checks: [{ id: randomUUID(), name: '到账时限', type: 'includes', value: '今天' }],
  })
  // Same external IDs on A and B, distinct internal samples. Only the first
  // two pairs regress. The third and fifth pair split a tag and entity across sides.
  const pairs: [string, string[], string[]][] = [
    ['flow-1', ['已弃用', '补寄', '退款'], ['已弃用', '补寄']],
    ['flow-2', ['退款'], ['补寄']],
    ['flow-3', ['青柠'], ['退款']],
    ['mixed', ['青柠', '退款'], ['已弃用']],
    ['amended', ['青柠'], ['青柠', '退款']],
    ['archive', ['已弃用'], []],
    ['stable', ['青柠'], ['青柠']],
    ['override', ['补寄'], []],
  ]
  const upload = async (run: string) => {
    const rows = pairs.map(([sampleId, left, right], i) => {
      const tags = run === a ? left : right
      return {
        sampleId,
        userText: run + '的原话 ' + sampleId,
        reply: run === b && i < 2 ? '明天' : '今天',
        ...(tags.length && { ontologyTags: tags }),
      }
    })
    const { report } = await post<{ report: EvidenceReport }>('/evidence/import', { run, rows })
    return (key: string) => report.a.find((s) => s.data.sampleId === key)!.id
  }
  const left = await upload(a)
  const right = await upload(b)
  const state = await read()
  const node = state.nodes.find((n) => n.id === fruit.id)!
  for (const run of [a, b]) {
    const runRevision = run === a ? state.runRevision : state.otherRevision
    await post(path, {
      run,
      runRevision,
      label: '青柠',
      revision: null,
      action: 'confirm',
      nodeId: node.id,
      nodeRevision: node.revision,
    })
    await post(path, { run, runRevision, label: '已弃用', revision: null, action: 'ignore' })
  }
  await post(path, {
    run: a,
    runRevision: state.runRevision,
    label: '补寄',
    revision: null,
    action: 'ignore',
    sampleId: left('override'),
  })
  for (const [run, sampleId] of [
    [a, 'override'],
    [b, 'amended'],
  ]) {
    await post('/evidence/import', { run, rows: [{ sampleId, responseMs: 120 }] })
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  await page.getByLabel('基准批次', { exact: true }).selectOption(a)
  await page.getByLabel('对比批次', { exact: true }).selectOption(mode === 'single' ? '' : b)
  if (english) {
    await button('外观与语言').click()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 320, height: 568 })
  }
  const writes: { run: string; sampleId: string; label: string; action: string }[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === api + path) writes.push(r.postDataJSON())
  })
  const title = english ? 'Compare rule cases' : '规则样本对比'
  const queue = english ? 'Continuous review' : '连续复核'
  await page.locator('.er-bar').getByRole('button', { name: title, exact: true }).click()
  const hub = page.getByRole('dialog', { name: title, exact: true })
  const dialog = page.getByRole('dialog', { name: queue, exact: true })
  const status = hub.getByLabel(english ? 'Ontology tag status' : '本体标签状态', { exact: true })
  const scope = hub.getByLabel(english ? 'Review scope' : '复核范围', { exact: true })
  const pairsShown = hub.locator('.ec-pair')
  const search = hub.getByRole('searchbox')
  const start = button(queue)
  const label = dialog.getByLabel(english ? 'Tag to review' : '复核标签', { exact: true })
  await expect(status).toHaveValue('all')
  if (mode === 'single') await expect(scope).toHaveCount(0)
  else await expect(scope).toHaveValue('both')
  const flow = async () => {
    await status.selectOption('pending')
    await search.fill('flow-')
    await hub.getByRole('button', { name: '通过转未通过 2', exact: true }).click()
    await expect(pairsShown).toHaveCount(2)
    await expect(hub).toContainText('4 个样本 · 5 个待处理标签')
    await expect(start).toHaveText('连续复核 · 5')
    await start.click()
    await expect(dialog).toContainText(a + '的原话 flow-1')
  }
  return {
    a,
    b,
    api,
    path,
    fruit,
    left,
    right,
    post,
    read,
    writes,
    hub,
    dialog,
    status,
    scope,
    pairsShown,
    search,
    start,
    label,
    button,
    flow,
  }
}

test('按质检结果与检索范围连续复核，同一样本先处理全部待审标签，再按 A、B 顺序前进', async ({ page }) => {
  const {
    a,
    b,
    fruit,
    left,
    right,
    read,
    writes,
    hub,
    dialog,
    status,
    scope,
    pairsShown,
    search,
    start,
    label,
    button,
    flow,
  } = await prepare(page)
  let refreshed = 0
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname.endsWith('/evidence/ontology') && url.searchParams.get('queue') === '1') refreshed++
  })
  await flow()
  await expect(dialog).toContainText('样本 1 / 4 · 已保存操作 0')
  await expect(label.locator('option')).toHaveCount(2)
  await label.selectOption('退款')
  await dialog.getByLabel('映射实体', { exact: true }).selectOption(fruit.id)
  await button('确认映射').click()
  await expect(label).toHaveValue('补寄')
  await expect(label.locator('option')).toHaveCount(1)
  await expect(dialog).toContainText(a + '的原话 flow-1')
  await expect(dialog).toContainText('样本 1 / 4 · 已保存操作 1')
  await expect(dialog.getByLabel('映射实体', { exact: true })).toHaveValue('')
  await expect(button('确认映射')).toBeDisabled()
  const ignore = button('仅此样本忽略')
  await ignore.click()
  for (const [run, key, tag] of [
    [b, 'flow-1', '补寄'],
    [a, 'flow-2', '退款'],
    [b, 'flow-2', '补寄'],
  ]) {
    await expect(dialog).toContainText(run + '的原话 ' + key)
    await expect(label).toHaveValue(tag)
    await expect(dialog).toContainText('已保存操作 ' + writes.length)
    expect(refreshed).toBe(0)
    await ignore.click()
  }
  await expect(dialog).toHaveCount(0)
  await expect(hub).toContainText('已保存操作 5 · 已跳过样本 0')
  await expect(status).toHaveValue('pending')
  await expect(scope).toHaveValue('both')
  await expect(search).toHaveValue('flow-')
  await expect(hub.getByRole('button', { name: '通过转未通过 0', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(start).toBeDisabled()
  await expect(pairsShown).toHaveCount(0)
  await expect.poll(() => refreshed).toBe(1)
  expect(writes.map((w) => [w.run, w.sampleId, w.label, w.action])).toEqual([
    [a, left('flow-1'), '退款', 'confirm'],
    [a, left('flow-1'), '补寄', 'ignore'],
    [b, right('flow-1'), '补寄', 'ignore'],
    [a, left('flow-2'), '退款', 'ignore'],
    [b, right('flow-2'), '补寄', 'ignore'],
  ])
  const state = await read()
  expect(state.groups.find((g) => g.run === a && g.label === '退款')?.overrides).toContainEqual(
    expect.objectContaining({ sampleId: left('flow-1'), status: 'confirmed', nodeId: fruit.id }),
  )
  expect(state.groups.find((g) => g.run === b && g.label === '退款')?.overrides ?? []).toHaveLength(0)
})

test('状态与实体必须在同一侧满足，区分增量与过期例外，按范围只沿用一个增量标签', async ({ page }) => {
  const { b, fruit, right, hub, dialog, scope, status, start, label, pairsShown, button, writes } =
    await prepare(page)
  const entity = hub.getByLabel('按本体实体筛选')
  await status.selectOption('unreviewed')
  await entity.selectOption(fruit.id)
  await expect(pairsShown).toHaveCount(1)
  await expect(pairsShown).toContainText('mixed')
  await pairsShown.locator('summary').click()
  await expect(pairsShown.locator('.ec-detail')).toHaveCount(2)
  await scope.selectOption('b')
  await expect(pairsShown).toHaveCount(0)
  await expect(start).toBeDisabled()
  await entity.selectOption('')
  await status.selectOption('confirmed')
  await expect(pairsShown).toHaveCount(1)
  await expect(pairsShown).toContainText('stable')
  await expect(start).toBeDisabled()
  await status.selectOption('ignored')
  await expect(pairsShown).toHaveCount(2)
  await expect(start).toBeDisabled()
  await status.selectOption('stale')
  await scope.selectOption('a')
  await expect(pairsShown).toHaveCount(1)
  await expect(pairsShown).toContainText('override')
  await start.click()
  await expect(dialog).toContainText('待复核例外')
  await expect(button('此样本沿用默认值')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await scope.selectOption('b')
  await expect(pairsShown).toHaveCount(1)
  await expect(pairsShown).toContainText('amended')
  await expect(start).toHaveText('连续复核 · 1')
  await start.click()
  await expect(label.locator('option')).toHaveCount(1)
  await expect(label).toHaveValue('青柠')
  await button('此样本沿用默认值').click()
  await expect(dialog).toHaveCount(0)
  await expect(start).toBeDisabled()
  await expect(pairsShown).toHaveCount(0)
  expect(writes).toMatchObject([{ run: b, sampleId: right('amended'), label: '青柠', action: 'accept' }])
  await status.selectOption('unreviewed')
  await entity.selectOption(fruit.id)
  await expect(pairsShown).toHaveCount(1)
  await expect(pairsShown).toContainText('amended')
  await start.click()
  await expect(label).toHaveValue('退款')
  await expect(label.locator('option')).toHaveCount(1)
  await page.keyboard.press('Escape')
  expect(writes).toHaveLength(1)
})

test('跳过仅跳当前侧，另一人变更规则后过期提交不前进，重读和退出不改其余待审样本', async ({ page }) => {
  const { a, b, path, post, read, right, writes, dialog, label, button, flow } = await prepare(page)
  await flow()
  await button('跳过此样本').click()
  await expect(dialog).toContainText(b + '的原话 flow-1')
  await expect(dialog).toContainText('样本 2 / 4 · 已保存操作 0')
  expect(writes).toHaveLength(0)
  const state = await read()
  await post(path, {
    run: b,
    runRevision: state.otherRevision,
    sampleId: right('flow-2'),
    label: '补寄',
    action: 'ignore',
    revision: null,
  })
  const concurrent = await read()
  await button('仅此样本忽略').click()
  await expect(dialog).toContainText('标签或批次已变化，本次未提交。')
  await button('重新读取').click()
  await expect(dialog).toContainText(b + '的原话 flow-1')
  await expect(label).toHaveValue('补寄')
  await expect(dialog).toContainText('样本 2 / 4 · 已保存操作 0')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect(writes).toMatchObject([{ run: b, sampleId: right('flow-1'), label: '补寄' }])
  const after = await read()
  expect(after.groups).toEqual(concurrent.groups)
  expect(after.groups.find((g) => g.run === a && g.label === '退款')?.overrides ?? []).toHaveLength(0)
})

test('320px 英文按基准侧跳过多标签样本，退出后保留多项筛选且不提交', async ({ page }) => {
  const { hub, scope, status, pairsShown, search, start, dialog, label, button, writes } = await prepare(
    page,
    'english',
  )
  await status.selectOption('unreviewed')
  await scope.selectOption('a')
  await search.fill('flow-')
  await expect(pairsShown).toHaveCount(2)
  await expect(start).toContainText('3')
  expect(await hub.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await start.click()
  await expect(label.locator('option')).toHaveCount(2)
  await button('Skip sample').click()
  await expect(dialog).toContainText('基准的原话 flow-2')
  await expect(label).toHaveValue('退款')
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(status).toHaveValue('unreviewed')
  await expect(scope).toHaveValue('a')
  await expect(hub).toContainText('Saved decisions 0 · Skipped samples 1')
  await expect(search).toHaveValue('flow-')
  await expect(start).toContainText('3')
  expect(writes).toHaveLength(0)
})

test('仅基准批次不提供选侧，真实写入应答前不可跳过或退出，随后退出仅保留本次处置', async ({ page }) => {
  const { a, api, path, left, button, dialog, status, search, start, label, writes, read } = await prepare(
    page,
    'single',
  )
  await status.selectOption('pending')
  await search.fill('flow-1')
  await expect(start).toHaveText('连续复核 · 2')
  await start.click()
  await label.selectOption('退款')
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  let committed!: (ok: boolean) => void
  const ready = new Promise<boolean>((resolve) => {
    committed = resolve
  })
  await page.route(
    '**' + api + path + '?view=sample',
    async (route) => {
      const response = await route.fetch()
      committed(response.ok())
      await hold
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  try {
    await button('仅此样本忽略').click()
    expect(await ready).toBe(true)
    await expect(button('跳过此样本')).toBeDisabled()
    await expect(button('仅此样本忽略')).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    await expect(label).toHaveValue('退款')
  } finally {
    release()
  }
  await expect(label).toHaveValue('补寄')
  await page.keyboard.press('Escape')
  await expect(start).toHaveText('连续复核 · 1')
  expect(writes).toMatchObject([{ run: a, sampleId: left('flow-1'), label: '退款', action: 'ignore' }])
  expect((await read()).groups.find((g) => g.run === a && g.label === '退款')?.overrides).toMatchObject([
    { sampleId: left('flow-1'), status: 'ignored' },
  ])
})

test('代理丢失回执后停留当前样本，重读显示原标签状态，不把下一标签当作重试提交', async ({ page }) => {
  const { api, path, hub, dialog, label, scope, status, search, start, writes, button, pairsShown } =
    await prepare(page)
  await scope.selectOption('a')
  await status.selectOption('pending')
  await search.fill('flow-1')
  await expect(pairsShown.locator('summary .ec-pending')).toHaveText('待处理 · A 2')
  await start.click()
  await label.selectOption('退款')
  await page.route(
    '**' + api + path + '?view=sample',
    async (route) => {
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      await route.fulfill({ status: 502, body: 'upstream response lost' })
    },
    { times: 1 },
  )
  await button('仅此样本忽略').click()
  await expect(dialog).toContainText('提交结果尚未确认，请重新读取后核对。')
  await expect(label).toHaveCount(0)
  await button('重新读取').click()
  await expect(dialog).toContainText('重读结果 · 退款 · 已忽略')
  await expect(label).toHaveValue('补寄')
  await expect(dialog).toContainText('样本 1 / 1')
  await page.keyboard.press('Escape')
  await expect(hub).toContainText('未收到有效回执，请核对复核轨迹 · 1')
  await expect(start).toHaveText('连续复核 · 1')
  expect(writes.map((x) => x.label)).toEqual(['退款'])
})

test('队列开始后其他人处置了下一样本，重新检查状态并停止，不把已忽略标签带入表单', async ({ page }) => {
  const { a, post, read, path, scope, status, search, button, start, label, dialog, writes } =
    await prepare(page)
  await scope.selectOption('a')
  await search.fill('flow-')
  await status.selectOption('unreviewed')
  await start.click()
  await expect(label).toBeVisible()
  const snapshot = await read()
  await post(path, {
    run: a,
    runRevision: snapshot.runRevision,
    revision: null,
    label: '退款',
    action: 'ignore',
  })
  await button('跳过此样本').click()
  await expect(dialog).toContainText('当前样本已无符合筛选的待处理标签。')
  await expect(dialog).toContainText('样本 2 / 2')
  await expect(label).toHaveCount(0)
  await expect(button('仅此样本忽略')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(start).toHaveText('连续复核 · 1')
  expect(writes).toEqual([])
})

function isQueue(url: URL, path: string) {
  return (
    url.pathname === path &&
    url.searchParams.get('view') === 'confirmed' &&
    url.searchParams.get('queue') === '1'
  )
}

for (const damage of ['样本数错误', '缺少计数']) {
  test('紧凑索引损坏时不猜测待审数量，只读重试恢复真实分布 · ' + damage, async ({ page }) => {
    const { api, path, hub, status, scope, start, pairsShown, button, writes } = await prepare(page)
    await page.keyboard.press('Escape')
    await expect(hub).toHaveCount(0)
    let reads = 0
    await page.route(
      (url) => isQueue(url, api + path),
      async (route) => {
        const response = await route.fetch()
        expect(response.ok()).toBeTruthy()
        expect(new URL(route.request().url()).searchParams.get('layout')).toBe('compact')
        const index = await response.json()
        expect(index.layout).toBe('compact')
        expect(index.counts).toBeTruthy()
        if (++reads === 1) {
          if (damage === '样本数错误') index.size++
          else delete index.counts
        }
        await route.fulfill({ response, json: index })
      },
      { times: 2 },
    )
    await button('规则样本对比').click()
    const error = hub.locator('.ec-entities [role=alert]')
    await expect(error).toContainText('本体索引不完整，请重试。')
    await expect(status).toHaveCount(0)
    await expect(hub.getByRole('button', { name: '连续复核', disabled: false })).toHaveCount(0)
    await error.getByRole('button', { name: '重试', exact: true }).click()
    await expect(status).toHaveValue('all')
    await expect(error).toHaveCount(0)
    await expect(start).toBeEnabled()
    await status.selectOption('pending')
    await expect(hub).toContainText('8 个样本 · 10 个待处理标签')
    await expect(pairsShown).toHaveCount(6)
    await status.selectOption('stale')
    await scope.selectOption('b')
    await expect(pairsShown).toHaveCount(1)
    await expect(pairsShown).toContainText('amended')
    expect(reads).toBe(2)
    expect(writes).toHaveLength(0)
  })
}

test('退出后整批刷新失败保留本地进度，索引重试在途不能用旧数据启动复核', async ({ page }) => {
  const {
    api,
    path,
    hub,
    status,
    scope,
    search,
    pairsShown,
    fruit,
    start,
    dialog,
    label,
    button,
    writes,
    left,
  } = await prepare(page)
  await scope.selectOption('a')
  await status.selectOption('pending')
  await search.fill('flow-1')
  await pairsShown.locator('summary').click()
  await expect(start).toHaveText('连续复核 · 2')
  await start.click()
  await label.selectOption('退款')
  await dialog.getByLabel('映射实体', { exact: true }).selectOption(fruit.id)
  await button('确认映射').click()
  await expect(label).toHaveValue('补寄')
  const indexRoute = (url: URL) => isQueue(url, api + path)
  await page.route(indexRoute, (route) => route.abort(), { times: 1 })
  await page.keyboard.press('Escape')
  const failure = hub.locator('.ec-entities [role=alert]')
  await expect(failure).toBeVisible()
  const current = pairsShown.locator('.ec-detail').first()
  await expect(current.locator('.ec-mapped .tag')).toHaveAttribute('title', fruit.id)
  await expect(current.locator('.ec-tag-counts')).toContainText('尚未处置 1')
  await expect(start).toHaveText('连续复核 · 1')
  await expect(start).toBeDisabled()

  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  let ready!: (ok: boolean) => void
  const responseReady = new Promise<boolean>((resolve) => {
    ready = resolve
  })
  await page.route(
    indexRoute,
    async (route) => {
      const response = await route.fetch()
      ready(response.ok())
      await hold
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  try {
    await failure.getByRole('button', { name: '重试', exact: true }).click()
    expect(await responseReady).toBe(true)
    // Let the retry render before inspecting the control. Its old error state
    // is disabled too, and can survive until the first frame after the click.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await expect(start).toBeDisabled()
    await expect(start).toHaveText('连续复核 · 1')
    await expect(current.locator('.ec-mapped .tag')).toHaveAttribute('title', fruit.id)
    await expect(dialog).toHaveCount(0)
  } finally {
    release()
  }
  await expect(start).toBeEnabled()
  await expect(failure).toHaveCount(0)
  await start.click()
  await expect(label).toHaveValue('补寄')
  await expect(label.locator('option')).toHaveCount(1)
  await page.keyboard.press('Escape')
  expect(writes).toMatchObject([{ action: 'confirm', label: '退款', sampleId: left('flow-1') }])
})

test('交换批次后紧凑引用按新侧别定位，旧索引仍返回样本 ID 和完整计数', async ({ page }) => {
  const {
    api,
    path,
    a,
    b,
    fruit,
    hub,
    status,
    scope,
    pairsShown,
    start,
    dialog,
    label,
    button,
    writes,
    left,
    right,
  } = await prepare(page)
  const legacy = await page.request.get(
    api + path + '?' + new URLSearchParams({ run: a, other: b, view: 'confirmed', queue: '1' }),
  )
  expect(legacy.ok()).toBeTruthy()
  const index = await legacy.json()
  expect(index).not.toHaveProperty('layout')
  expect(index.queue[left('flow-1')]).toEqual({ stale: 0, unreviewed: 2, ignored: 1, confirmed: 0 })
  expect(index.queue[right('flow-1')]).toEqual({ stale: 0, unreviewed: 1, ignored: 1, confirmed: 0 })
  expect(index.nodes).toContainEqual(
    expect.objectContaining({ id: fruit.id, sampleIds: expect.arrayContaining([left('mixed')]) }),
  )
  await scope.selectOption('a')
  await status.selectOption('stale')
  await expect(pairsShown).toContainText('override')
  await page.keyboard.press('Escape')
  await button('交换基准与对比').click()
  await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue(b)
  await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue(a)
  const reversed = page.waitForResponse((r) => {
    const url = new URL(r.url())
    return (
      isQueue(url, api + path) && url.searchParams.get('run') === b && url.searchParams.get('other') === a
    )
  })
  await button('规则样本对比').click()
  const compact = await (await reversed).json()
  expect(compact).toMatchObject({
    layout: 'compact',
    runRevision: index.otherRevision,
    otherRevision: index.runRevision,
  })
  await expect(hub.locator('.ec-banner')).toContainText('A · ' + b)
  await scope.selectOption('a')
  await status.selectOption('stale')
  await expect(pairsShown).toHaveCount(1)
  await expect(pairsShown).toContainText('amended')
  await start.click()
  await expect(dialog).toContainText(b + '的原话 amended')
  await expect(label).toHaveValue('青柠')
  await button('此样本沿用默认值').click()
  await expect(dialog).toHaveCount(0)
  await expect(pairsShown).toHaveCount(0)
  await scope.selectOption('b')
  await expect(pairsShown).toHaveCount(1)
  await expect(pairsShown).toContainText('override')
  expect(writes).toMatchObject([{ action: 'accept', run: b, sampleId: right('amended') }])
})

test('同批次追加后保留队列的 A/B 顺序与全部筛选，刷新不自动重启，手动复核定位新版 B 样本', async ({
  page,
}) => {
  const {
    a,
    b,
    api,
    path,
    post,
    read,
    right,
    fruit,
    button,
    hub,
    status,
    scope,
    search,
    pairsShown,
    start,
    dialog,
    label,
    writes,
  } = await prepare(page)
  await page.keyboard.press('Escape')
  // This side has a confirmed entity and a different, still-unreviewed tag.
  const snapshot = await read()
  await post(path, {
    run: b,
    runRevision: snapshot.otherRevision,
    sampleId: right('flow-1'),
    label: '已弃用',
    revision: snapshot.groups.find((g) => g.run === b && g.label === '已弃用')!.revision,
    action: 'confirm',
    nodeId: fruit.id,
    nodeRevision: snapshot.nodes.find((n) => n.id === fruit.id)!.revision,
  })
  await button('规则样本对比').click()
  const entity = hub.getByLabel('按本体实体筛选')
  await scope.selectOption('b')
  await status.selectOption('pending')
  await search.fill('flow-')
  await entity.selectOption(fruit.id)
  const regression = hub.getByRole('button', { name: '通过转未通过 1', exact: true })
  await regression.click()
  await expect(pairsShown).toHaveCount(1)
  await expect(pairsShown).toContainText('flow-1')
  const requests: Record<string, string>[] = []
  page.on('request', (r) => {
    const url = new URL(r.url())
    if (url.pathname === api + path + '/sample') requests.push(Object.fromEntries(url.searchParams))
  })
  await post('/evidence/import', { run: b, rows: [{ sampleId: 'new', reply: '明天', ontologyTags: '补寄' }] })
  const updated = await read()
  expect(updated.otherRevision).not.toBe(snapshot.otherRevision)
  await start.click()
  await expect(dialog).toContainText('批次已变化，请重新加载评测结果。')
  await dialog.getByRole('button', { name: '刷新批次', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(start).toBeEnabled()
  await expect(hub.locator('.ec-banner')).toContainText('A · ' + a + ' B · ' + b)
  await expect(scope).toHaveValue('b')
  await expect(status).toHaveValue('pending')
  await expect(search).toHaveValue('flow-')
  await expect(entity).toHaveValue(fruit.id)
  await expect(regression).toHaveAttribute('aria-pressed', 'true')
  await expect(pairsShown).toHaveCount(1)
  await expect(pairsShown).toContainText('flow-1')
  await expect(start).toHaveText('连续复核 · 1')
  expect(requests).toEqual([{ run: b, runRevision: snapshot.otherRevision, sampleId: right('flow-1') }])
  await start.click()
  await expect(dialog).toContainText(b + '的原话 flow-1')
  await expect(label).toHaveValue('补寄')
  expect(requests[1]).toEqual({ run: b, runRevision: updated.otherRevision, sampleId: right('flow-1') })
  await page.keyboard.press('Escape')
  expect(writes).toEqual([])
})

test('同名批次重建后不进入替代批次，也不能跳过失效一侧并沿用旧配对复核', async ({ page }) => {
  const { a, start, dialog, read, button, post, search, status, writes } = await prepare(page)
  await status.selectOption('pending')
  await search.fill('flow-1')
  await expect(start).toHaveText('连续复核 · 3')
  const state = await read()
  await post('/evidence/remove', { run: a, revision: state.runRevision })
  await post('/evidence/import', {
    run: a,
    rows: [{ sampleId: 'flow-1', userText: '重建后的内容', reply: '今天', ontologyTags: ['替代标签'] }],
  })
  await start.click()
  await expect(dialog).toContainText('批次已变化')
  await expect(button('跳过此样本')).toBeDisabled()
  await button('刷新批次').click()
  await expect(dialog).toContainText('批次已重建')
  await expect(button('跳过此样本')).toBeDisabled()
  await expect(dialog.locator('.eo-override')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(start).toHaveCount(0)
  await expect(button('刷新批次')).toBeVisible()
  expect(writes).toEqual([])
})
