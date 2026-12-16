import { test, expect, type Page } from '@playwright/test'
import type { TagReport } from '../evidenceOntology'
import { newWorkspace } from './commitFixture'

const title = '随身听保修说明'
const old = '凭发票保修 7 天。'
const newer = '凭购买记录保修 14 天，支持线上登记。'
const newest = '保修期已调整为 30 天，请以订单签收日为准。'
const run = '华东售后 · 12 月'
const label = '保修期限'
async function prepare(page: Page, exception = false) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const endpoint = api + '/evidence/ontology'
  const update = async (content: string, publish = false) => {
    const res = await page.request.put(api + '/knowledge/tenant/documents/service', {
      data: { title, content, category: '售后服务', keywords: ['售后登记'], publish },
    })
    expect(res.ok()).toBe(true)
  }
  const read = async (): Promise<TagReport> =>
    (await page.request.get(endpoint + '?' + new URLSearchParams({ run }))).json()
  await update(old, true)
  await page.request.post(api + '/knowledge/ontology/nodes', { data: { name: title, type: 'concept' } })
  const result = await page.request.post(api + '/evidence/import', {
    data: {
      run,
      rows: [
        { sampleId: 'W-1', userText: '保修多久？', reply: old, ontologyTags: [label, '其他话题'] },
        { sampleId: 'W-2', userText: '保修日期从哪天算？', reply: old, ontologyTags: [label, '另一个标签'] },
        { sampleId: 'W-3', userText: '怎么改地址？', reply: '请打开订单详情。', ontologyTags: ['地址维护'] },
      ],
    },
  })
  expect(result.ok()).toBe(true)
  const confirm = async (index?: number) => {
    const current = await read()
    const n = current.nodes.find((n) => n.name === title && n.type === 'document')!
    const g = current.groups.find((g) => g.label === label)!
    const r = await page.request.post(endpoint, {
      data: {
        run,
        runRevision: current.runRevision,
        label,
        revision: g.revision,
        action: 'confirm',
        nodeId: n.id,
        nodeRevision: n.revision,
        sampleId: index == null ? undefined : g.sampleIds[index],
      },
    })
    expect(r.ok()).toBe(true)
    return n
  }
  const previous = await confirm()
  if (exception) await confirm(1)
  await update(newer)
  const fresh = (await read()).nodes.find((n) => n.id === previous.id)!
  const writes: Record<string, unknown>[] = []
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === endpoint) writes.push(req.postDataJSON())
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const links = page.getByRole('dialog', { name: '外部评测案例', exact: true })
  const pending = links.locator('.ks-doc-changes .ks-item')
  const active = links.locator('.ks-linked-run .ks-item')
  const stars = prefix + '/studio#knowledge?tab=ontology'
  await page.goto(stars)
  await page.getByLabel('搜索实体').fill(title)
  await page.locator('.ks aside .ks-item').filter({ hasText: '知识文档' }).click()
  await expect(page.locator('.ks aside h2')).toHaveText(title)
  await button('外部评测案例').click()
  await expect(pending).toContainText(label)
  await expect(pending).toContainText('复核标签 1')
  await expect(active).toHaveCount(0)
  const items = page.locator('.eo-item')
  const pairs = page.locator('.eo-pair')
  const target = page.getByLabel('映射实体', { exact: true })
  const open = async () => {
    await pending.click()
    await expect(page.getByLabel('标签复核状态')).toHaveValue('document')
    await expect(button('标签复核')).toHaveAttribute('aria-pressed', 'true')
  }
  return {
    read,
    confirm,
    update,
    previous,
    fresh,
    button,
    links,
    pending,
    active,
    items,
    pairs,
    target,
    open,
    writes,
    endpoint,
    api,
  }
}

test('从文档反查改版标签，核对租户草稿后先更新默认，再单独复核例外，返回星图恢复有效命中', async ({
  page,
}) => {
  const { fresh, button, links, pending, active, items, pairs, target, open, writes, read } = await prepare(
    page,
    true,
  )
  await open()
  await expect(items).toHaveCount(1)
  await expect(pairs).toHaveCount(2)
  await expect(pairs.filter({ hasText: 'W-3' })).toHaveCount(0)
  await expect(target).toHaveValue('')
  await button('核对当前版本').click()
  await expect(page.locator('.eo-doc-body')).toHaveText(newer)
  await expect(page.locator('.eo-doc')).toContainText('已修改的草稿')
  await button('选用此版本').click()
  await expect(target).toHaveValue(fresh.id)
  expect(writes).toEqual([])
  await button('确认映射').click()
  await expect(page.locator('.eo-editor')).toContainText('仅样本例外需要复核')
  await expect(pairs).toHaveCount(1)
  await expect(pairs).toContainText('W-2')
  await button('返回知识星图').click()
  await expect(pending).toHaveCount(1)
  await expect(active).toContainText('样本 1')
  await open()
  await button('单样本复核').click()
  const modal = page.getByRole('dialog', { name: '单样本复核' })
  await expect(modal.getByLabel('复核标签')).toBeDisabled()
  await expect(modal.getByLabel('复核标签')).toHaveValue(label)
  await page.setViewportSize({ width: 320, height: 568 })
  await button('核对当前版本').click()
  await expect(modal.locator('.eo-doc-body')).toHaveText(newer)
  expect(await modal.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await button('选用此版本').click()
  await modal.getByRole('button', { name: '确认映射' }).click()
  await expect(modal).toHaveCount(0)
  await expect(page.locator('.eo-empty')).toContainText('此文档暂无待复核标签')
  expect(writes).toHaveLength(2)
  expect(writes[0]).not.toHaveProperty('sampleId')
  const now = (await read()).groups.find((g) => g.label === label)!
  expect(writes[1]).toMatchObject({
    sampleId: now.sampleIds[1],
    nodeId: fresh.id,
    nodeRevision: fresh.revision,
  })
  expect(now.status).toBe('confirmed')
  expect(now.overrides?.[0].status).toBe('confirmed')
  await button('返回知识星图').click()
  await expect(links).toBeVisible()
  await expect(active).toContainText('样本 2')
  await expect(pending).toHaveCount(0)
  await active.click()
  await expect(page.getByLabel('按确认实体筛选')).toHaveValue(fresh.id)
  await expect(pairs).toHaveCount(2)
})

test('文档预览和提交分别核对版本，回改原标题及正文也不能沿用已选旧版本', async ({ page }) => {
  const { open, update, read, writes, button, endpoint, target } = await prepare(page)
  await open()
  await update(newest)
  await button('核对当前版本').click()
  await expect(page.locator('.eo-doc [role=alert]')).toContainText('文档已更新或撤回')
  await expect(button('选用此版本')).toHaveCount(0)
  await expect(page.locator('.eo-doc')).not.toContainText(newest)
  await button('刷新标签').click()
  await button('核对当前版本').click()
  await expect(page.locator('.eo-doc-body')).toHaveText(newest)
  await button('选用此版本').click()
  await update(newer)
  await update(newest)
  const before = await read()
  const saved = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === endpoint,
  )
  await button('确认映射').click()
  expect((await saved).status()).toBe(409)
  await expect(page.locator('.eo [role=alert]')).toContainText('未提交本次操作')
  await expect(target).toHaveValue('')
  expect((await read()).groups).toEqual(before.groups)
  expect(writes).toHaveLength(1)
})

test('已被同事复核的改版入口不回退到其他标签，只有主动清空才展开', async ({ page }) => {
  const { confirm, open, items, button, pairs, writes, active, pending } = await prepare(page)
  await confirm()
  await open()
  await expect(items).toHaveCount(0)
  await expect(pairs).toHaveCount(0)
  await expect(button('确认映射')).toHaveCount(0)
  await button('清空筛选').click()
  await expect(items).toHaveCount(4)
  await button('返回知识星图').click()
  await expect(pending).toHaveCount(0)
  await expect(active).toContainText('样本 2')
  expect(writes).toEqual([])
})

test('已确认的样本可只读查看对应文档，折叠后延迟响应不能在其他标签下显示正文', async ({ page }) => {
  const { confirm, button, active, links, api, writes } = await prepare(page)
  await confirm()
  await links.getByRole('button', { name: '刷新' }).click()
  await active.click()
  await page
    .locator('.eo-pair')
    .filter({ hasText: 'W-1' })
    .getByRole('button', { name: '单样本复核' })
    .click()
  const modal = page.getByRole('dialog', { name: '单样本复核' })
  const tags = modal.getByLabel('复核标签')
  await tags.selectOption(label)
  const show = modal.getByRole('button', { name: '核对当前版本' })
  await show.click()
  await expect(modal.locator('.eo-doc-body')).toHaveText(newer)
  await expect(button('选用此版本')).toHaveCount(0)
  await button('收起文档').click()
  let done!: () => void, release!: () => void
  const complete = new Promise<void>((resolve) => {
    done = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const url = api + '/knowledge/review-document'
  await page.route(
    (u) => u.pathname === url,
    async (route) => {
      const response = await route.fetch()
      await held
      await route.fulfill({ response }).catch(() => {})
      done()
    },
    { times: 1 },
  )
  const requested = page.waitForRequest((r) => new URL(r.url()).pathname === url)
  await show.click()
  await requested
  try {
    await tags.selectOption('其他话题')
    await expect(modal.locator('.eo-doc')).toHaveCount(0)
  } finally {
    release()
  }
  await complete
  await expect(modal).not.toContainText(newer)
  expect(writes).toEqual([])
})

test('文档删除后同名重建不能接管旧的待复核入口', async ({ page }) => {
  const { api, open, items, pairs, update, writes, read, previous, button } = await prepare(page)
  const deleted = await page.request.delete(api + '/knowledge/tenant/documents/service')
  expect(deleted.ok()).toBe(true)
  await update(newer, true)
  const current = (await read()).nodes.find((n) => n.name === title && n.type === 'document')!
  expect(current.id).not.toBe(previous.id)
  await open()
  await expect(page.locator('.eo-empty')).toContainText('文档不在当前目录中')
  await expect(items).toHaveCount(0)
  await expect(pairs).toHaveCount(0)
  await expect(button('确认映射')).toHaveCount(0)
  await expect(button('核对当前版本')).toHaveCount(0)
  expect(writes).toEqual([])
})

test('未配置本地规则仍可核查原回复和打开配置，关闭后保留待复核标签', async ({ page }) => {
  const { open, button, writes } = await prepare(page)
  await open()
  await button('核查关联回复').click()
  const modal = page.getByRole('dialog', { name: '核查关联回复' })
  await expect(modal.getByRole('article')).toHaveCount(2)
  await expect(modal.getByRole('article').first()).toContainText(old)
  await expect(modal.getByText('此版本没有启用的本地回复检查项')).toBeVisible()
  await expect(modal.getByRole('button', { name: '记录本页质检' })).toHaveCount(0)
  await modal.getByRole('button', { name: '配置质检策略' }).click()
  await expect(modal).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: '评测规则', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByLabel('标签复核状态')).toHaveValue('document')
  await expect(page.locator('.eo-editor h3')).toHaveText(label)
  expect(writes).toEqual([])
})
