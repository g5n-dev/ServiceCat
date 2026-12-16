import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { EvidenceReport } from '../evidence'
import type { TagReport } from '../evidenceOntology'
import type { RuleHistory } from '../evidenceRules'
import type { ReplyCheck, Review } from '../replyChecks'
import { newWorkspace } from './commitFixture'

const title = '录音笔保修条款'
const run = '华中售后回访'
const label = '保修期限'
const oldReply = '旧答复，签收后 7 天内保修。'
const currentReply = '新答复，签收后 14 天内保修。'
const content = '签收后保修 14 天，凭购买记录可线上登记。'
const reason = '历史订单按旧政策处理，已人工核实'
const previous: ReplyCheck = { id: randomUUID(), name: '旧版时限', type: 'includes', value: '7 天' }
const include: ReplyCheck = { id: randomUUID(), name: '现行时限', type: 'includes', value: '14 天' }
const exclude: ReplyCheck = { id: randomUUID(), name: '禁用旧期限', type: 'excludes', value: '7 天' }

async function screenshot(page: Page, name: string) {
  const dir = process.env.SERVICECAT_DOC_CHECK_SHOTS
  if (dir) await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
}

async function prepare(page: Page, extra = 0) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/evidence'
  const knowledge = prefix + '/api/knowledge'
  const query = '?' + new URLSearchParams({ run })
  const mapping = async (): Promise<TagReport> => (await page.request.get(api + '/ontology' + query)).json()
  const records = async (): Promise<Review[]> => (await page.request.get(api + '/reviews' + query)).json()
  const update = async (body: string, publish = false) => {
    const response = await page.request.put(knowledge + '/tenant/documents/service', {
      data: { title, content: body, category: '售后', keywords: ['保修登记'], publish },
    })
    expect(response.ok()).toBe(true)
  }
  const post = async (url: string, data: unknown) => {
    const response = await page.request.post(url, { data })
    expect(response.ok(), url + ' ' + response.status()).toBe(true)
    return response
  }
  await update('签收后保修 7 天。', true)
  await post(knowledge + '/ontology/nodes', { name: title, type: 'concept' })
  await post(api + '/import', {
    run,
    rows: [
      { sampleId: 'D-old', userText: '多久内能保修？', reply: oldReply, ontologyTags: [label] },
      { sampleId: 'D-new', userText: '保修期几天？', reply: currentReply, ontologyTags: [label] },
      { sampleId: 'D-empty', userText: '如何登记？', ontologyTags: [label] },
      { sampleId: 'D-moved', userText: '保修流程', reply: oldReply, ontologyTags: [label] },
      ...Array.from({ length: extra }, (_, i) => ({
        sampleId: 'tail-' + (i + 1),
        userText: '保修期限',
        reply: currentReply,
        ontologyTags: [label],
      })),
      { sampleId: 'D-other', userText: '保修地址', reply: oldReply, ontologyTags: ['寄修流程'] },
    ],
  })
  const report: EvidenceReport = await (await page.request.get(api + '/report' + query)).json()
  const sample = (key: string) => report.a.find((s) => s.data.sampleId === key)!.id
  const bind = async (type: 'concept' | 'document', sampleId?: string) => {
    const data = await mapping()
    const node = data.nodes.find((n) => n.type === type && n.name === title)!
    const group = data.groups.find((g) => g.label === label)!
    await post(api + '/ontology', {
      run,
      label,
      sampleId,
      action: 'confirm',
      nodeId: node.id,
      nodeRevision: node.revision,
      runRevision: data.runRevision,
      revision: group.revision,
    })
  }
  await bind('document')
  await bind('concept', sample('D-moved'))
  await update(content)
  const publish = async (base: string | null, note: string, checks: ReplyCheck[]) => {
    const response = await post(api + '/rules/publish', { base, note, checks, gates: [] })
    const result: RuleHistory = await response.json()
    return result.versions[0].id
  }
  const older = await publish(null, '七天保修', [previous])
  const latest = await publish(older, '延长保修期限', [include, exclude])
  // A regular review with the opposite outcome must stay authoritative for this exact sample/version.
  const revision = report.run.revision
  const response = await post(api + '/reviews/run', {
    run,
    revision,
    version: latest,
    samples: [sample('D-old')],
  })
  const [ordinary]: Review[] = await response.json()
  await post(api + '/reviews/override', { id: ordinary.id, status: 'pass', reason })
  const before = await mapping()
  const group = before.groups.find((g) => g.label === label)!
  expect(group).toMatchObject({ status: 'stale', documentChanged: true })
  expect(group.overrides).toMatchObject([{ sampleId: sample('D-moved'), status: 'confirmed' }])
  const nodeRevision = before.nodes.find((node) => node.id === group.nodeId)!.revision
  const documentScope = { label, nodeId: group.nodeId, nodeRevision, revision: group.revision }
  await page.goto(prefix + '/studio#knowledge?tab=ontology')
  await page.getByLabel('搜索实体').fill(title)
  await page.locator('.ks aside .ks-item').filter({ hasText: '知识文档' }).click()
  await expect(page.locator('.ks aside h2')).toHaveText(title)
  await page.getByRole('button', { name: '外部评测案例', exact: true }).click()
  await page.locator('.ks-doc-changes .ks-item').click()
  await expect(page.getByLabel('标签复核状态')).toHaveValue('document')
  const launch = page.getByRole('button', { name: '核查关联回复', exact: true })
  await expect(launch).toBeVisible()
  await launch.click()
  const modal = page.getByRole('dialog', { name: '核查关联回复', exact: true })
  await expect(modal).toBeVisible()
  const cards = modal.locator('.edc-case')
  const version = modal.getByLabel('质检规则版本', { exact: true })
  const check = modal.getByLabel('回复检查项', { exact: true })
  const search = modal.getByLabel('搜索回复原文', { exact: true })
  const save = modal.getByRole('button', { name: '记录本页质检', exact: true })
  const submit = async () => {
    const pending = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === api + '/reviews/run',
    )
    await save.click()
    return pending
  }
  return {
    api,
    mapping,
    records,
    update,
    sample,
    older,
    latest,
    before,
    modal,
    cards,
    version,
    check,
    search,
    save,
    submit,
    revision,
    documentScope,
    ordinary,
    launch,
  }
}

test('改版核查仅命中当前文档的实际回复，版本和检查项切换后只记录筛选结果', async ({ page }) => {
  const {
    cards,
    version,
    latest,
    modal,
    check,
    older,
    search,
    save,
    submit,
    records,
    mapping,
    sample,
    before,
    revision,
    documentScope,
    ordinary,
    launch,
  } = await prepare(page)
  const past = cards.filter({ hasText: 'D-old' })
  const recent = cards.filter({ hasText: 'D-new' })
  await expect(version).toHaveValue(latest)
  await expect(check).toHaveValue('')
  await expect(modal).toContainText('缺少回复 1')
  await expect(cards).toHaveCount(2)
  await expect(past).toContainText(oldReply)
  await expect(recent).toContainText(currentReply)
  await expect(cards.filter({ hasText: /D-(empty|moved|other)/ })).toHaveCount(0)
  await expect(past).toContainText(include.name)
  await expect(past).toContainText(exclude.name)
  const preview = modal.getByRole('button', { name: '核对当前版本', exact: true })
  const collapse = modal.getByRole('button', { name: '收起文档', exact: true })
  await preview.click()
  await expect(modal.locator('.eo-doc-body')).toHaveText(content)
  await screenshot(page, 'doc-checks-desktop')
  const compare = modal.getByRole('button', { name: '对照上一版 V1' })
  await compare.click()
  await expect(past.locator('.edc-compare b')).toHaveText(['V1 · 通过', 'V2 · 未通过'])
  await expect(recent.locator('.edc-compare b')).toHaveText(['V1 · 未通过', 'V2 · 通过'])
  await screenshot(page, 'doc-checks-compare')
  await check.selectOption(include.id)
  await expect(past.locator('.edc-compare b')).toHaveText(['V1 · 无对应检查项', 'V2 · 未通过'])
  await compare.click()
  await collapse.click()
  await check.selectOption(include.id)
  await expect(past).toContainText(include.name)
  await expect(past).not.toContainText(exclude.name)
  await expect(past).toContainText('未通过')
  await expect(recent).not.toContainText('未通过')
  await expect(recent).toContainText('通过')
  await version.selectOption(older)
  await expect(check).toHaveValue('')
  await expect(past).toContainText(previous.name)
  await expect(past).not.toContainText(include.name)
  await expect(recent).toContainText('未通过')
  await version.selectOption(latest)
  await check.selectOption(exclude.id)
  await search.fill('旧答复')
  await expect(cards).toHaveCount(1)
  await expect(past).toContainText(exclude.name)
  await expect(past).not.toContainText(include.name)
  await expect(past).toContainText(oldReply)
  await page.setViewportSize({ width: 320, height: 568 })
  await preview.click()
  await expect(modal.locator('.eo-doc-body')).toHaveText(content)
  await expect(modal.getByRole('button', { name: '选用此版本' })).toHaveCount(0)
  for (const el of [modal, past])
    expect(await el.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  await screenshot(page, 'doc-checks-mobile')
  await collapse.click()
  await expect(check).toHaveValue(exclude.id)
  await expect(search).toHaveValue('旧答复')
  await expect(cards).toHaveCount(1)
  const saved = await submit()
  expect(saved.ok()).toBe(true)
  expect(saved.request().postDataJSON()).toEqual({
    run,
    revision,
    version: latest,
    samples: [sample('D-old')],
    documentScope,
  })
  await expect(save).toBeDisabled()
  const entries = await records()
  expect(entries).toHaveLength(2)
  expect(entries.find((r) => r.id === ordinary.id)).toMatchObject({ manual: { status: 'pass', reason } })
  expect(entries.find((r) => r.documentScope)).toMatchObject({
    version: latest,
    documentScope,
    sample: sample('D-old'),
    findings: [
      { id: include.id, status: 'fail' },
      { id: exclude.id, status: 'fail' },
    ],
  })
  expect((await mapping()).groups).toEqual(before.groups)
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  await expect(page.getByLabel('标签复核状态')).toHaveValue('document')
  await expect(page.locator('.eo-editor h3')).toHaveText(label)
  await launch.click()
  await search.fill('旧答复')
  await expect(save).toBeDisabled()
  await search.fill('新答复')
  await expect(save).toBeEnabled()
  await expect(search).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(search).toHaveValue('')
  await expect(cards).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  await page.locator('.ev-tabs').getByRole('button', { name: '回复质检' }).click()
  const row = page.locator('.rc-review').filter({ hasText: 'D-old' })
  await expect(row.locator('strong[data-status]')).toHaveText('通过')
  await expect(row.locator(':scope > p').filter({ hasText: reason })).toBeVisible()
  await row.locator('summary').click()
  const history = row.locator('.rc-history')
  await expect(history).toHaveCount(2)
  await expect(history.filter({ hasText: '文档改版核查' })).toContainText('未通过')
  await expect(history.filter({ hasText: reason })).not.toContainText('文档改版核查')
  await page.setViewportSize({ width: 1440, height: 900 })
  const audited = page.getByRole('button', { name: '改版核查记录 · 1' })
  await audited.click()
  await expect(page.locator('.rc-review')).toHaveCount(1)
  await expect(row.locator('strong[data-status]')).toHaveText('未通过')
  await expect(row.locator('summary')).toHaveText('常规质检 · 通过')
  await row.locator('summary').click()
  await expect(row.locator('.rc-history')).toContainText(reason)
  await expect(page.getByRole('button', { name: /运行本页规则|AI 质检|人工复核/ })).toHaveCount(0)
  const byLabel = page.getByPlaceholder('搜索标签、文档编号或回复')
  await byLabel.fill('其他标签')
  await expect(page.locator('.rc-review')).toHaveCount(0)
  await byLabel.fill(label)
  await expect(row).toBeVisible()
  await screenshot(page, 'doc-checks-history')
  await audited.click()
  await expect(row.locator('strong[data-status]')).toHaveText('通过')
})

test('核查期间文档再次改版，即使改回原文也必须拒绝过期质检，刷新前不能重提', async ({ page }) => {
  const { api, cards, search, save, modal, update, mapping, records, documentScope } = await prepare(page)
  await search.fill('新答复')
  await expect(cards).toHaveCount(1)
  await expect(save).toBeEnabled()
  const before = await records()
  await update('签收后保修 30 天。')
  await update(content)
  const changed = await mapping()
  expect(changed.nodes.find((n) => n.id === documentScope.nodeId)!.revision).not.toEqual(
    documentScope.nodeRevision,
  )
  const writes: string[] = []
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === api + '/reviews/run') writes.push(r.url())
  })
  const preview = page.waitForResponse((r) => new URL(r.url()).pathname === api + '/reviews/preview')
  await save.click()
  const response = await preview
  expect(writes).toEqual([])
  expect(response.status()).toBe(409)
  expect(response.request().postDataJSON().documentScope).toEqual(documentScope)
  await expect(modal.getByRole('alert')).toBeVisible()
  await expect(save).toBeDisabled()
  await expect(modal.getByRole('button', { name: '刷新标签', exact: true })).toBeEnabled()
  expect(await records()).toEqual(before)
  expect((await mapping()).groups).toEqual(changed.groups)
})

test('改版核查按页保存，重读后只复检未记录的适用回复，不把检索内容写入地址或存储', async ({ page }) => {
  const { api, modal, cards, submit, save, search, sample, launch, records } = await prepare(page, 12)
  const buttons = (name: RegExp) => modal.getByRole('button', { name })
  await expect(cards).toHaveCount(12)
  await buttons(/下一页/).click()
  await expect(cards).toHaveCount(2)
  const response = await submit()
  expect(response.status()).toBe(200)
  expect(response.request().postDataJSON().samples).toEqual([sample('tail-11'), sample('tail-12')])
  await expect(save).toBeDisabled()
  await buttons(/上一页/).click()
  await buttons(/仅看未通过/).click()
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText('D-old')
  await buttons(/仅看未通过/).click()
  await search.fill('７天')
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText('D-old')
  await search.fill('私有检索词-TEMP')
  await expect(cards).toHaveCount(0)
  await expect(save).toBeDisabled()
  expect(
    await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])),
  ).not.toContain('私有检索词-TEMP')
  await buttons(/^关闭$/).click()
  await page.route(
    (u) => u.pathname === api + '/reviews',
    (route) => route.fulfill({ status: 503, json: { error: '记录暂时无法读取' } }),
    { times: 1 },
  )
  await launch.click()
  await expect(modal.getByRole('alert')).toContainText('记录暂时无法读取')
  await expect(save).toHaveCount(0)
  await buttons(/重新读取/).click()
  await expect(save).toBeEnabled()
  await buttons(/下一页/).click()
  await expect(save).toBeDisabled()
  expect(await records()).toHaveLength(3)
})

test('预览发现文档过期就停用记录，刷新后读取新版本和原有待复核样本', async ({ page }) => {
  const { update, modal, save, launch, cards, records } = await prepare(page)
  await expect(save).toBeEnabled()
  const before = await records()
  await update('签收后保修 30 天。')
  const preview = modal.getByRole('button', { name: '核对当前版本' })
  await preview.click()
  await expect(modal.getByRole('alert')).toContainText('文档已更新或撤回')
  await expect(save).toBeDisabled()
  await modal.getByRole('button', { name: '刷新标签' }).click()
  await expect(modal).toHaveCount(0)
  await launch.click()
  await preview.click()
  await expect(modal.locator('.eo-doc-body')).toContainText('签收后保修 30 天')
  await expect(cards).toHaveCount(2)
  await expect(save).toBeEnabled()
  expect(await records()).toEqual(before)
})

test('英文深色窄屏可用键盘对照上一版，核查结果不横向溢出', async ({ page }) => {
  const { modal } = await prepare(page)
  await modal.getByRole('button', { name: '关闭', exact: true }).click()
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: '深色', exact: true }).check()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  const open = page.getByRole('button', { name: 'Check linked replies' })
  await open.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Check linked replies' })
  const compare = dialog.getByRole('button', { name: 'Compare with V1' })
  await compare.focus()
  await page.keyboard.press('Space')
  const rows = dialog.locator('.edc-case')
  await expect(rows).toHaveCount(2)
  await expect(rows.first().locator('.edc-compare b')).toHaveText([/^V1 · Passed$/i, /^V2 · Failed$/i])
  await expect(dialog).not.toContainText('对照上一版')
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await rows.first().evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await screenshot(page, 'doc-checks-dark')
  await page.keyboard.press('Escape')
  await expect(open).toBeFocused()
})
