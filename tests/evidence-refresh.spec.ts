import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import type { EvidenceReport } from '../evidence'
import type { CompactQueue } from '../evidenceCompact'
import type { TagGroup, TagReport } from '../evidenceOntology'
import { newWorkspace } from './commitFixture'

const a = '原版'
const b = '候选'
const label = '蓝牙耳机'
const topic = '补寄'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function prepare(page: Page, reviewer: APIRequestContext) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const ontology = '/evidence/ontology'
  async function post<T>(path: string, data: unknown, client = page.request): Promise<T> {
    const response = await client.post(api + path, { data })
    expect(response.ok(), path + ' ' + response.status()).toBeTruthy()
    return response.json()
  }
  const actor = { name: '复核乙', password: randomUUID() }
  await post('/auth/users', { ...actor, role: 'operator' })
  await post('/auth/login', actor, reviewer)
  await post('/knowledge/ontology/nodes', { name: label, type: 'product' })
  await post('/evidence/rules/publish', {
    base: null,
    gates: [],
    note: '复查换货政策',
    checks: [{ id: randomUUID(), type: 'includes', name: '明确处理期限', value: '今天' }],
  })
  async function upload(run: string) {
    const { report } = await post<{ report: EvidenceReport }>('/evidence/import', {
      run,
      rows: [
        {
          sampleId: 'SC-01',
          userText: run + '原话',
          reply: run === a ? '今天' : '明天',
          ontologyTags: [label, topic],
        },
      ],
    })
    return report.a[0].id
  }
  const left = await upload(a)
  const right = await upload(b)
  expect(left).not.toBe(right)
  const read = async (): Promise<TagReport> =>
    (await reviewer.get(api + ontology + '?' + new URLSearchParams({ run: a, other: b }))).json()
  const tags = await read()
  const node = tags.nodes.find((n) => n.name === label)!
  const decision = async (run: string, tag: string, action: 'ignore' | 'confirm') => {
    const current = await read()
    const group = current.groups.find((g) => g.run === run && g.label === tag)!
    return post<TagGroup>(
      ontology,
      {
        run,
        runRevision: run === a ? current.runRevision : current.otherRevision,
        label: tag,
        revision: group.revision,
        action,
        ...(action === 'confirm' && { nodeId: node.id, nodeRevision: node.revision }),
      },
      reviewer,
    )
  }
  await decision(a, label, 'confirm')
  await decision(b, label, 'confirm')
  const writes: { run: string; sampleId: string; label: string; action: string; queueEntityId?: string }[] =
    []
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === api + ontology) writes.push(r.postDataJSON())
  })
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  const hub = page.getByRole('dialog', { name: '规则样本对比', exact: true })
  const single = page.getByRole('dialog', { name: '单样本复核', exact: true })
  const queue = page.getByRole('dialog', { name: '连续复核', exact: true })
  const start = hub.getByRole('button', { name: '连续复核', exact: true })
  const entity = hub.getByLabel('按本体实体筛选')
  const scope = hub.getByLabel('复核范围')
  const status = hub.getByLabel('本体标签状态')
  const pair = hub.locator('.ec-pair')
  const sides = pair.locator('.ec-detail')
  await page.locator('.er-bar').getByRole('button', { name: '规则样本对比' }).click()
  await expect(start).toHaveText('连续复核 · 2')
  await scope.selectOption('b')
  await expect(start).toHaveText('连续复核 · 1')
  async function submit(button: Locator, code: number) {
    const [ack] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === api + ontology,
      ),
      button.click(),
    ])
    expect(ack.status()).toBe(code)
  }
  return {
    path: api + ontology,
    submit,
    hub,
    single,
    queue,
    start,
    scope,
    status,
    pair,
    sides,
    entity,
    node,
    left,
    right,
    read,
    decision,
    writes,
  }
}

test('连续复核开始后另一人撤销当前侧的实体映射，不允许在失效的实体筛选下继续写入', async ({
  page,
  request,
}) => {
  const { hub, queue, scope, status, entity, node, start, decision, read, submit, left, right, writes } =
    await prepare(page, request)
  const ignore = queue.getByRole('button', { name: '仅此样本忽略' })
  await entity.selectOption(node.id)
  await status.selectOption('pending')
  await start.click()
  await expect(queue.getByLabel('复核标签')).toHaveValue(topic)
  await expect(queue).toContainText(b + '原话')
  // The revision of the submitted tag is still valid, but it no longer
  // belongs in this entity's queue. A's identical external ID cannot qualify B.
  expect((await decision(b, label, 'ignore')).by).toBe('复核乙')
  const concurrent = await read()
  await submit(ignore, 409)
  await expect(queue).toContainText('标签或批次已变化，本次未提交。')
  await queue.getByRole('button', { name: '重新读取' }).click()
  await expect(queue).toContainText('此样本与所选实体已无有效关联。可跳过此样本，或退出后调整筛选。')
  await expect(ignore).toHaveCount(0)
  await expect(queue.getByLabel('映射实体', { exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(queue).toHaveCount(0)
  await expect(hub).toContainText('已保存操作 0')
  await expect(scope).toHaveValue('b')
  await expect(entity).toHaveValue(node.id)
  await expect(start).toHaveText('连续复核 · 0')
  await expect(start).toBeDisabled()
  expect((await read()).groups).toEqual(concurrent.groups)
  expect(writes).toMatchObject([
    { run: b, sampleId: right, label: topic, action: 'ignore', queueEntityId: node.id },
  ])

  await scope.selectOption('a')
  await start.click()
  await expect(queue).toContainText(a + '原话')
  await submit(ignore, 200)
  await expect(queue).toHaveCount(0)
  await scope.selectOption('b')
  await entity.selectOption('')
  await expect(start).toHaveText('连续复核 · 1')
  await start.click()
  await expect(queue).toContainText(b + '原话')
  await submit(ignore, 200)
  await expect(queue).toHaveCount(0)
  await expect(start).toHaveText('连续复核 · 0')
  expect(writes).toHaveLength(3)
  expect(writes[1]).toMatchObject({
    run: a,
    sampleId: left,
    label: topic,
    action: 'ignore',
    queueEntityId: node.id,
  })
  expect(writes[2]).toMatchObject({ run: b, sampleId: right, label: topic, action: 'ignore' })
  expect(writes[2]).not.toHaveProperty('queueEntityId')
  const saved = await read()
  for (const [run, sampleId] of [
    [a, left],
    [b, right],
  ])
    expect(saved.groups.find((g) => g.run === run && g.label === topic)?.overrides).toMatchObject([
      { sampleId, status: 'ignored' },
    ])
})

test('单样本读取到他人撤销的映射，退出时对比徽标和同侧实体筛选应与读取结果一致', async ({
  page,
  request,
}) => {
  const { hub, pair, sides, single, node, scope, entity, decision, writes, path, submit, left, read } =
    await prepare(page, request)
  await pair.locator('summary').click()
  const badge = '.ec-mapped .tag'
  await expect(sides.last().locator(badge)).toHaveAttribute('title', node.id)
  await decision(b, label, 'ignore')
  await sides.last().getByRole('button', { name: '单样本复核' }).click()
  await single.getByLabel('复核标签').selectOption(label)
  await expect(single.locator('.eo-decision')).toContainText('已忽略')
  await page.keyboard.press('Escape')
  await expect(single).toHaveCount(0)
  await expect(sides.last().locator('.ec-tag-counts')).toContainText('已忽略 1')
  await expect(sides.last().locator(badge)).toHaveCount(0)
  await expect(sides.first().locator(badge)).toHaveAttribute('title', node.id)
  await entity.selectOption(node.id)
  await expect(pair).toHaveCount(0)
  await scope.selectOption('a')
  await expect(pair).toHaveCount(1)
  expect(writes).toEqual([])

  // On A, hold the stale index returned after a 409. Another change lands
  // before the explicit reread. The old response must not override that reread.
  await pair.locator('summary').click()
  await sides.first().getByRole('button', { name: '单样本复核' }).click()
  await expect(single.getByLabel('复核标签')).toHaveValue(topic)
  await decision(a, topic, 'ignore')
  const hold = deferred()
  const received = deferred<CompactQueue>()
  const done = deferred()
  await page.route(
    (url) => url.pathname === path && url.searchParams.get('layout') === 'compact',
    async (route) => {
      const response = await route.fetch()
      received.resolve(await response.json())
      await hold.promise
      // The reread can supersede the HTTP request before its response arrives.
      await route.fulfill({ response }).catch(() => {})
      done.resolve()
    },
    { times: 1 },
  )
  try {
    await submit(single.getByRole('button', { name: '仅此样本忽略' }), 409)
    const { counts } = await received.promise
    expect(counts[left] ?? counts[left.slice(0, 8)]).toEqual([0, 1, 1])
    expect(writes).toMatchObject([{ run: a, sampleId: left, label: topic, action: 'ignore' }])
    expect(writes[0]).toHaveProperty('queueEntityId', node.id)
    await decision(a, topic, 'confirm')
    await single.getByRole('button', { name: '重新读取' }).click()
    await expect(single.getByLabel('复核标签')).toHaveValue(topic)
    await expect(single.locator('.eo-decision')).toContainText(label)
    await page.keyboard.press('Escape')
    await expect(single).toHaveCount(0)
  } finally {
    hold.resolve()
  }
  await done.promise
  await expect(hub.locator('.ec-queue')).toHaveAttribute('aria-busy', 'false')
  await expect(sides.first().locator('.ec-tag-counts')).toHaveText('已确认 2')
  await expect(hub.locator('.ec-queue')).toContainText('当前范围无待处理标签')
  await expect(pair).toHaveCount(1)
  await expect(sides.first().locator(badge)).toHaveCount(1)
  await expect(sides.last().locator('.ec-tag-counts')).toContainText('已忽略 1')
  expect(writes).toHaveLength(1)
  expect((await read()).groups.find((g) => g.run === a && g.label === topic)).toMatchObject({
    status: 'confirmed',
    by: '复核乙',
  })
})

test('本体样本对照在写入前复核被编辑侧，失去最后关联时保留另一侧并阻止误写', async ({ page, request }) => {
  const { single, node, decision, read, submit, left, right, writes } = await prepare(page, request)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '本体标签', exact: true }).click()
  await page.getByRole('button', { name: '样本对照', exact: true }).click()
  const entity = page.getByLabel('按确认实体筛选')
  await entity.selectOption(node.id)
  const sides = page.locator('.eo-sides > div')
  const review = (i: number) => sides.nth(i).getByRole('button', { name: '单样本复核' })
  await review(1).click()
  await single.getByLabel('复核标签').selectOption(topic)
  await decision(b, label, 'ignore')
  const before = await read()
  await submit(single.getByRole('button', { name: '仅此样本忽略' }), 409)
  await expect(single).toHaveCount(0)
  await expect(page.locator('.eo [role=alert]')).toContainText('未提交本次操作')
  await expect(entity).toHaveValue(node.id)
  await expect(review(1)).toHaveCount(0)
  await expect(sides.last()).toContainText('仅供对照')
  expect((await read()).groups).toEqual(before.groups)
  await review(0).click()
  await single.getByLabel('复核标签').selectOption(topic)
  await submit(single.getByRole('button', { name: '仅此样本忽略' }), 200)
  await expect(sides.first()).toContainText('样本例外')
  expect(writes).toMatchObject([
    { run: b, sampleId: right, label: topic, queueEntityId: node.id },
    { run: a, sampleId: left, label: topic, queueEntityId: node.id },
  ])
  await entity.selectOption('')
  await expect(review(1)).toBeVisible()
})

test('规则对比的单样本复核绑定当前侧原有实体，另一标签版本未变也应阻止过期操作', async ({
  page,
  request,
}) => {
  const { single, pair, entity, node, sides, decision, read, submit, right, writes } = await prepare(
    page,
    request,
  )
  await entity.selectOption(node.id)
  await pair.locator('summary').click()
  await sides.last().getByRole('button', { name: '单样本复核' }).click()
  await expect(single.getByLabel('复核标签')).toHaveValue(topic)
  await decision(b, label, 'ignore')
  const before = await read()
  await submit(single.getByRole('button', { name: '仅此样本忽略' }), 409)
  expect((await read()).groups).toEqual(before.groups)
  expect(writes).toMatchObject([{ run: b, sampleId: right, label: topic, queueEntityId: node.id }])
  await single.getByRole('button', { name: '重新读取' }).click()
  await expect(single).toContainText('此样本与所选实体已无有效关联')
  await expect(single.getByRole('button', { name: '仅此样本忽略' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(pair).toHaveCount(0)
})
