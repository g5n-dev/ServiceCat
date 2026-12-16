import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import type { EvidenceReport } from '../evidence'
import type { TagReport } from '../evidenceOntology'
import type { RuleHistory } from '../evidenceRules'
import type { Review } from '../replyChecks'
import { newWorkspace } from './commitFixture'

const archive = '上期质检 · 华东'
const current = '本期质检 · 华东'
const title = '录音笔售后说明'
const label = '保修期'
const manual = '按历史凭证人工核实'
const preference = '用户更偏好简洁表述'
const prompt = '客户编号私密原话'
const reply = '保修登记内部答复'
const article = '内部保修流程说明'
const privateText = [prompt, reply, manual, preference, article]

async function screenshot(page: Page, name: string) {
  const dir = process.env.SERVICECAT_RETENTION_SHOTS
  if (dir) await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
}

async function prepare(page: Page, used = 500) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const root = api + '/evidence'
  const reviews = root + '/reviews'
  async function post<T>(url: string, data: unknown, client = page.request): Promise<T> {
    const response = await client.post(url, { data })
    expect(response.ok(), url + ' ' + response.status()).toBeTruthy()
    return response.json()
  }
  const read = async (run: string): Promise<Review[]> =>
    (await page.request.get(reviews + '?' + new URLSearchParams({ run }))).json()
  const tags = async (run: string): Promise<TagReport> =>
    (await page.request.get(root + '/ontology?' + new URLSearchParams({ run }))).json()
  const update = async (days: number, publish: boolean) => {
    const response = await page.request.put(api + '/knowledge/tenant/documents/service', {
      data: { title, content: article + days + '天', category: '售后', keywords: ['保修登记'], publish },
    })
    expect(response.ok()).toBeTruthy()
  }
  const publish = async (base: string | null, days: number) => {
    const history = await post<RuleHistory>(root + '/rules/publish', {
      base,
      note: '保修期 ' + days + ' 天',
      gates: [],
      checks: [{ id: randomUUID(), type: 'includes', name: '包含期限', value: days + '天' }],
    })
    return history.versions[0].id
  }
  const first = await publish(null, 7)
  const second = await publish(first, 14)
  await update(7, true)
  async function upload(run: string, count: number) {
    const { report } = await post<{ report: EvidenceReport }>(root + '/import', {
      run,
      rows: Array.from({ length: count }, (_, i) => ({
        sampleId: 'SC-' + i,
        userText: prompt + i,
        reply: reply + (run === archive ? '7天' : '14天'),
        ontologyTags: i < 2 ? [label] : [],
      })),
    })
    const data = await tags(run)
    const group = data.groups.find((g) => g.label === label)!
    const node = data.nodes.find((n) => n.type === 'document' && n.name === title)!
    await post(root + '/ontology', {
      run,
      label,
      revision: group.revision,
      runRevision: data.runRevision,
      action: 'confirm',
      nodeId: node.id,
      nodeRevision: node.revision,
    })
    return { run, revision: report.run.revision, samples: report.a.map((s) => s.id) }
  }
  const past = await upload(archive, 501)
  const target = await upload(current, 2)
  await update(14, false)
  const scope = await tags(archive)
  const group = scope.groups.find((g) => g.label === label)!
  const documentScope = {
    nodeId: group.nodeId,
    nodeRevision: scope.nodes.find((n) => n.id === group.nodeId)!.revision,
    label,
    revision: group.revision,
  }
  // The first expiring review is both manually adjudicated and used by an active preference vote.
  // The second is a document check from another rule version.
  const run = reviews + '/run'
  const [oldest] = await post<Review[]>(run, { ...past, version: first, samples: past.samples.slice(0, 1) })
  await post(reviews + '/override', { id: oldest.id, status: 'pass', reason: manual })
  await post(root + '/preference/vote', {
    run: archive,
    other: current,
    revA: past.revision,
    revB: target.revision,
    version: first,
    a: oldest.sample,
    b: target.samples[0],
    choice: 'b',
    previous: null,
    reason: preference,
  })
  await post(run, { ...past, version: second, samples: past.samples.slice(1, 2), documentScope })
  for (let i = 2; i < used; i += 100)
    await post(run, { ...past, version: second, samples: past.samples.slice(i, Math.min(used, i + 100)) })
  const list = await read(archive)
  expect(list).toHaveLength(used)
  expect(list.at(-1)).toMatchObject({ id: oldest.id, manual: { reason: manual } })
  expect(list.at(-2)).toMatchObject({ documentScope })
  const ids = async () => (await read(archive)).map((r) => r.id)
  async function concurrentReview(client: APIRequestContext) {
    const actor = { name: '复核同事', password: randomUUID() }
    await post(api + '/auth/users', { ...actor, role: 'operator' })
    await post(api + '/auth/login', actor, client)
    const next = { ...past, version: second, samples: past.samples.slice(500) }
    const preview = await post<{ revision: string }>(reviews + '/preview', next, client)
    await post(run, { ...next, retentionRevision: preview.revision }, client)
  }
  const dialog = page.getByRole('dialog', { name: '确认质检留存影响', exact: true })
  const calls: string[] = []
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname
    if (r.method() === 'POST' && path.startsWith(reviews + '/')) calls.push(path.slice(reviews.length + 1))
  })
  async function click(control: Locator, endpoint: string) {
    await expect(control).toBeEnabled()
    const done = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname.startsWith(reviews + '/'),
    )
    await control.click()
    const response = await done
    expect(new URL(response.url()).pathname).toBe(reviews + '/' + endpoint)
    return response
  }
  async function preview(button: Locator, moved = false) {
    const response = await click(button, 'preview')
    expect(response.ok()).toBe(true)
    const body = response.request().postDataJSON()
    expect(body).not.toHaveProperty('retentionRevision')
    expect(body).toMatchObject({ run: current, revision: target.revision, version: second })
    expect(body.samples.slice().sort()).toEqual(target.samples.slice().sort())
    const result = await response.json()
    expect(result.revision).toBeTruthy()
    const affected = moved ? 0 : 1
    expect(result).toMatchObject({
      used: 500,
      evict: 2,
      incoming: 2,
      manual: affected,
      voted: affected,
      votes: affected,
      documents: 1,
      groups: moved
        ? [{ run: archive, version: 2, count: 2, documents: 1 }]
        : [
            { run: archive, version: 1, count: 1, manual: 1, voted: 1 },
            { run: archive, version: 2, count: 1, documents: 1 },
          ],
    })
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText(archive)
    await expect(dialog).toContainText('V2')
    if (!moved) await expect(dialog).toContainText('V1')
    await expect(dialog).toContainText('人工复核 ' + affected)
    await expect(dialog).toContainText('偏好关联 ' + affected)
    await expect(dialog).toContainText('文档核查 1')
    for (const text of privateText) {
      expect(JSON.stringify([body, result])).not.toContain(text)
      await expect(dialog).not.toContainText(text)
    }
    return { ...body, retentionRevision: result.revision }
  }
  async function confirm(expected: unknown, status = 200) {
    const response = await click(dialog.getByRole('button', { name: '确认替换并记录' }), 'run')
    expect(response.status()).toBe(status)
    expect(response.request().postDataJSON()).toEqual(expected)
    await expect(dialog).toHaveCount(0)
  }
  const studio = prefix + '/studio'
  async function ordinary() {
    await page.goto(studio + '#evaluations?tab=evidence')
    await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue(current)
    await page.locator('.ev-tabs').getByRole('button', { name: '回复质检' }).click()
    return page.getByRole('button', { name: /运行本页规则/ })
  }
  return { studio, dialog, read, ids, calls, tags, concurrentReview, preview, confirm, ordinary, click }
}

test('普通批量质检先核对淘汰影响，取消无写入，并发改变范围后需重新预览', async ({ page, request }) => {
  const { ordinary, dialog, read, ids, calls, concurrentReview, preview, confirm } = await prepare(page)
  const initial = await ids()
  const button = await ordinary()
  await preview(button)
  await screenshot(page, 'retention-desktop')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(calls).toEqual(['preview'])
  expect(await ids()).toEqual(initial)
  expect(await read(current)).toEqual([])
  const stale = await preview(button)
  await concurrentReview(request)
  const moved = await ids()
  expect(moved.slice(1)).toEqual(initial.slice(0, -1))
  await confirm(stale, 409)
  await expect(page.getByRole('alert')).toContainText('质检留存范围已变化，请重新预览后确认')
  expect(calls).toEqual(['preview', 'preview', 'run'])
  expect(await ids()).toEqual(moved)
  expect(await read(current)).toEqual([])
  const fresh = await preview(button, true)
  expect(fresh.retentionRevision).not.toBe(stale.retentionRevision)
  await confirm(fresh)
  await expect(button).toBeDisabled()
  expect(await ids()).toEqual(moved.slice(0, -2))
  expect(await read(current)).toHaveLength(2)
  expect(calls).toEqual(['preview', 'preview', 'run', 'preview', 'run'])
})

test('新增两条刚好达到 500 条，预览无替换，不要求额外确认', async ({ page }) => {
  const { ordinary, dialog, read, ids, calls, click } = await prepare(page, 498)
  const initial = await ids()
  const button = await ordinary()
  const result = await click(button, 'preview')
  expect(await result.json()).toMatchObject({ used: 498, incoming: 2, evict: 0, groups: [] })
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.rc-review')).toHaveCount(2)
  await expect(page.locator('.rc-review').filter({ hasText: '已记录' })).toHaveCount(2)
  expect(calls).toEqual(['preview', 'run'])
  expect(await ids()).toEqual(initial)
  expect(await read(current)).toHaveLength(2)
})

test('改版核查在窄屏下逐层退出，确认后仅替换预览的历史记录且不重新绑定文档', async ({ page }) => {
  const { studio, dialog, read, ids, calls, tags, preview, confirm } = await prepare(page)
  const initial = await ids()
  const before = await tags(current)
  await page.goto(studio + '#knowledge?tab=ontology')
  await page.getByLabel('搜索实体').fill(title)
  await page.locator('.ks aside .ks-item').filter({ hasText: '知识文档' }).click()
  await expect(page.locator('.ks aside h2')).toHaveText(title)
  await page.getByRole('button', { name: '外部评测案例', exact: true }).click()
  await page.locator('.ks-doc-changes .ks-item').filter({ hasText: current }).click()
  await page.getByRole('button', { name: '核查关联回复', exact: true }).click()
  const checks = page.getByRole('dialog', { name: '核查关联回复', exact: true })
  const search = checks.getByLabel('搜索回复原文')
  await search.fill('14天')
  await expect(checks.locator('.edc-case')).toHaveCount(2)
  await page.setViewportSize({ width: 320, height: 568 })
  const button = checks.getByRole('button', { name: '记录本页质检', exact: true })
  await preview(button)
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await expect(dialog.getByRole('heading', { name: '确认质检留存影响' })).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByRole('button', { name: '确认替换并记录' })).toBeInViewport({ ratio: 1 })
  await screenshot(page, 'retention-mobile')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(checks).toBeVisible()
  await expect(search).toHaveValue('14天')
  await expect(button).toBeEnabled()
  expect(calls).toEqual(['preview'])
  expect(await ids()).toEqual(initial)
  const fresh = await preview(button)
  expect(fresh.documentScope).toMatchObject({ label, revision: before.groups[0].revision })
  await confirm(fresh)
  await expect(button).toBeDisabled()
  expect(calls).toEqual(['preview', 'preview', 'run'])
  expect(await ids()).toEqual(initial.slice(0, -2))
  const written = await read(current)
  expect(written).toHaveLength(2)
  for (const row of written) expect(row.documentScope).toEqual(fresh.documentScope)
  expect((await tags(current)).groups).toEqual(before.groups)
})
