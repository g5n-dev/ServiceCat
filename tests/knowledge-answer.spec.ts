import { test, expect, type Page } from '@playwright/test'
import type { SearchExplanation } from '../knowledge'
import { newWorkspace } from './commitFixture'

async function fixture(page: Page) {
  const { prefix } = await newWorkspace(page)
  const base = prefix + '/api/knowledge'
  const publish = async (id: string, title: string, content: string, live = true) => {
    const r = await page.request.put(base + '/tenant/documents/' + id, {
      data: { title, content, keywords: ['银杏保修'], publish: live },
    })
    expect(r.ok()).toBeTruthy()
  }
  await publish('a', '银杏保修指南', '银杏保修期为两年。')
  await publish('b', '银杏保修政策', '银杏保修期为一年。')
  await publish('b', '银杏保修草稿', '仅限内部的修订', false)
  const query = page.getByLabel('模拟问题')
  const draft = page.getByLabel('候选回复', { exact: true })
  const audit = page.getByRole('region', { name: /回复依据核验|Reply evidence/ })
  const context = page.getByRole('region', { name: /问题覆盖|Question coverage/ })
  const open = async () => {
    await page.goto(prefix + '/studio#knowledge?tab=search')
    await query.fill('银杏保修')
  }
  return { base, query, draft, audit, context, open, publish }
}

test('检索来源、跨文档冲突与问题覆盖独立显示，点击引文只打开线上版本', async ({ page }) => {
  const { base, draft, audit, context, open, publish } = await fixture(page)
  const requests: unknown[] = []
  // Keep real documents, version stamps and navigation. Inject a fixed
  // reasoning path so ordering and policy changes cannot mask UI regressions.
  await page.route('**' + base + '/search', async (route) => {
    requests.push(route.request().postDataJSON())
    const response = await route.fetch()
    const data: SearchExplanation = await response.json()
    data.hits.sort((a, b) => a.id.localeCompare(b.id))
    const [a, b] = data.hits
    b.location = { headings: ['售后', '保修政策'], paragraph: 2, start: 14, end: 23, partial: true }
    b.retrieval = {
      fusion: 1,
      final: 80,
      graph: {
        seed: a.entityId,
        entityId: b.entityId!,
        via: '银杏服务',
        relations: ['references', 'appliesTo'],
        reverse: [false, true],
      },
    }
    data.context = {
      covered: 1,
      total: 4,
      expanded: 1,
      truncated: true,
      topics: [
        { label: '银杏售后', status: 'covered', hits: [0] },
        { label: '保修期限', status: 'conflict', hits: [0, 1] },
        { label: '保修地点', status: 'missing', hits: [] },
        { label: '运费', status: 'review', hits: [1] },
      ],
    }
    data.evidence = {
      verdict: 'conflict',
      total: 2,
      supported: 0,
      truncated: false,
      claims: [
        {
          text: '银杏保修期为两年。',
          status: 'conflict',
          evidence: [
            { hit: 0, quote: a.passage, relation: 'supports' },
            { hit: 1, quote: b.passage, relation: 'contradicts' },
          ],
        },
        { text: '保修运费全免。', status: 'insufficient', evidence: [] },
      ],
    }
    await route.fulfill({ response, json: data })
  })
  await open()
  const answer = '银杏保修期为两年。保修运费全免。'
  await draft.fill(answer)
  await draft.press('Control+Enter')
  await expect(context).toContainText('1 / 4')
  await expect(context).toContainText('补充召回 +1')
  await expect(context.locator('[data-status=missing]')).toContainText('保修地点')
  await expect(context.locator('[data-status=review]')).toContainText('需人工核对')
  expect(requests).toEqual([{ query: '银杏保修', explain: true, answer }])
  await context
    .locator('[data-status=conflict]')
    .getByRole('button', { name: /银杏保修政策/ })
    .click()
  const hit = page.locator('.kb-hit').nth(1)
  await expect(hit).toBeFocused()
  await expect(hit).toContainText('售后 › 保修政策 · 第 2 段 · 部分段落')
  await expect(hit.locator('.kr-path')).toContainText('银杏服务')
  await expect(hit.getByTitle('反向关系')).toContainText('适用于')
  await expect(audit).toContainText('有依据的陈述 0 / 2')
  await expect(audit.locator('[data-relation=supports]')).toContainText('银杏保修期为两年。')
  const opposing = audit.locator('[data-relation=contradicts]')
  await expect(opposing).toContainText('银杏保修期为一年。')
  await expect(opposing).toContainText('银杏服务')
  await opposing.click()
  const modal = page.getByRole('dialog')
  await expect(modal.locator('article')).toHaveText('银杏保修期为一年。')
  await expect(modal).not.toContainText('仅限内部')
  await page.goBack()
  await expect(draft).toHaveValue(answer)
  await expect(audit).toBeVisible()
  expect(
    await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])),
  ).not.toContain(answer)
  expect(requests).toHaveLength(1)
  await page.setViewportSize({ width: 360, height: 760 })
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await expect(context).toContainText('Question coverage')
  await expect(context).toContainText('Extra matches +1')
  await expect(audit).toContainText('Conflict found')
  await expect(audit).toContainText('Supported claims 0 / 2')
  await expect(opposing).toContainText('Paragraph 2')
  await expect(opposing).toContainText('Contradicts')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy()
  await publish('a', '银杏保修指南', '银杏保修期为三年。')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(audit).toHaveCount(0)
  await expect(context).toHaveCount(0)
  expect(requests).toHaveLength(1)
})

test('编辑回复可撤销在途核验，清空回复或更换问题后不保留旧证据', async ({ page }) => {
  const { base, draft, audit, context, open, query } = await fixture(page)
  let unblock!: () => void
  const pending = new Promise<void>((resolve) => {
    unblock = resolve
  })
  let calls = 0
  await page.route('**' + base + '/search', async (route) => {
    const id = ++calls
    const response = await route.fetch()
    const data: SearchExplanation = await response.json()
    data.evidence = {
      verdict: 'review',
      reason: 'coverage',
      total: 2,
      supported: 0,
      truncated: true,
      claims: [
        { text: '已办理。', status: 'action', evidence: [] },
        { text: '', status: 'sensitive', evidence: [] },
      ],
    }
    if (id === 1) await pending
    await route.fulfill({ response, json: data })
  })
  await open()
  const search = page.getByRole('button', { name: '检索', exact: true })
  await draft.fill('首个未完成请求')
  await search.click()
  await expect.poll(() => calls).toBe(1)
  await draft.fill('用户修改的回复')
  await expect(search).toBeEnabled()
  unblock()
  await expect(audit).toHaveCount(0)
  await search.click()
  await expect(audit).toContainText('未覆盖问题的全部主题')
  await expect(audit).toContainText('仅检查了部分内容')
  await expect(audit).toContainText('需核实执行结果')
  await expect(audit).toContainText('含敏感信息')
  await draft.clear()
  await expect(audit).toHaveCount(0)
  await search.click()
  await expect(audit).toContainText('命中片段自检')
  await query.fill('新的问题')
  await expect(audit).toHaveCount(0)
  await expect(context).toHaveCount(0)
})

test('真实检索与核验逐句引用两份相悖的线上知识，保留未覆盖的子问题', async ({ page }) => {
  const { draft, audit, context, open, query } = await fixture(page)
  await open()
  await draft.fill('银杏保修期为两年。')
  const search = page.getByRole('button', { name: '检索', exact: true })
  await search.click()
  await expect(audit).toContainText('发现冲突')
  await expect(audit.locator('[data-relation=supports]')).toContainText('银杏保修指南')
  await expect(audit.locator('[data-relation=contradicts]')).toContainText('银杏保修政策')
  await expect(audit).not.toContainText('仅限内部')
  await expect(page.locator('.kb-hit').getByText('首选', { exact: true })).toHaveCount(0)
  await draft.clear()
  await query.fill('银杏保修多久？另外发票怎么开？')
  await search.click()
  await expect(context.locator('[data-status=missing]')).toContainText('发票')
  await expect(context).toContainText('保修')
  await expect(audit).toContainText('命中片段自检')
  await expect(audit).not.toHaveAttribute('data-verdict', 'supported')
})

test('星图编号规则可新建、修改与清除，检索只展示含义并标记歧义', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const root = prefix + '/studio#knowledge?tab='
  const modal = page.getByRole('dialog')
  const side = page.locator('.ks aside')
  const kind = modal.getByLabel('编号识别')
  const code = modal.getByLabel('编号前缀')
  const digits = modal.getByLabel('数字位数')
  const save = modal.getByRole('button', { name: '保存', exact: true })
  const create = async (name: string, category: 'order' | 'product') => {
    await page.getByRole('button', { name: '新建实体', exact: true }).click()
    await modal.getByLabel('实体名称').fill(name)
    await kind.selectOption(category)
    await expect(save).toBeDisabled()
    await code.fill('0？')
    await expect(save).toBeDisabled()
    await code.fill('my-')
    await digits.selectOption('4')
    await expect(code).toHaveValue('MY-')
    await expect(modal).toContainText('MY-####')
    await modal.getByLabel('说明').fill('用于企业客服识别')
    await save.click()
    await expect(modal).toHaveCount(0)
    await expect(side.locator('h2')).toHaveText(name)
    await expect(side.locator('.ks-pattern')).toContainText('MY-####')
  }
  const editProduct = async () => {
    await page.goto(root + 'ontology')
    await page.getByLabel('搜索实体').fill('MY-')
    await side.locator('.ks-item').filter({ hasText: '云雀系列' }).click()
    await side.getByTitle('编辑实体').click()
    await expect(modal.getByLabel('说明')).toHaveValue('用于企业客服识别')
    await expect(kind).toHaveValue('product')
  }
  const meanings = page.getByRole('region', { name: /编号识别|Identifier matching/ })
  const inspect = async (query: string) => {
    await page.goto(root + 'search')
    await page.getByLabel('模拟问题').fill(query)
    await page.getByRole('button', { name: '检索', exact: true }).click()
    await expect(page.locator('.kb-search-summary')).toBeVisible()
    await expect(meanings).not.toContainText('MY-4521')
  }
  await page.goto(root + 'ontology')
  await create('渠道订单', 'order')
  await inspect('MY-4521')
  await expect(meanings).toContainText('渠道订单')
  await expect(meanings).toContainText('订单号')
  await expect(page.getByRole('region', { name: '问题覆盖' })).toHaveCount(0)
  await page.goto(root + 'ontology')
  await create('云雀系列', 'product')
  await inspect('MY-4521')
  await expect(meanings.getByRole('listitem')).toHaveCount(2)
  await expect(meanings).toContainText('产品型号')
  await expect(meanings.getByRole('status')).toContainText('编号含义存在冲突')
  await editProduct()
  await page.setViewportSize({ width: 320, height: 680 })
  await code.fill('mx9_')
  await digits.selectOption('3')
  await expect(modal).toContainText('MX9_###')
  expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy()
  await save.click()
  await expect(side.locator('.ks-pattern')).toContainText('MX9_###')
  await inspect('产品型号 MX9_123')
  await expect(meanings).toContainText('云雀系列')
  await expect(meanings).not.toContainText('MX9_123')
  await expect(meanings.getByRole('status')).toHaveCount(0)
  await page.goto(root + 'ontology')
  await page.getByLabel('搜索实体').fill('MX9_')
  await side.locator('.ks-item').filter({ hasText: '云雀系列' }).click()
  await side.getByTitle('编辑实体').click()
  await expect(digits).toHaveValue('3')
  await kind.selectOption('')
  await expect(modal.getByRole('status')).toContainText('清除编号规则')
  await save.click()
  await expect(modal).toHaveCount(0)
  await expect(side.locator('.ks-pattern')).toHaveCount(0)
  await expect(side).toContainText('用于企业客服识别')
  await inspect('MY-4521')
  await expect(meanings.getByRole('listitem')).toHaveCount(1)
  await expect(meanings).not.toContainText('存在歧义')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await expect(meanings).toContainText('Order number')
})

test('轮次工具按检索时来源逐篇查原文，次要来源改版后不回退到最新版本', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const post = async (path: string, data: unknown) => {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), await r.text()).toBeTruthy()
    return r.json()
  }
  const publish = async (id: string, title: string, keyword: string, content: string) => {
    const r = await page.request.put(api + '/knowledge/tenant/documents/' + id, {
      data: { title, content, keywords: [keyword], publish: true },
    })
    expect(r.ok()).toBeTruthy()
  }
  const refund = '退款在三个工作日内到账。'
  const freight = '退货运费由商家承担。'
  await publish('refund', '退款到账时间', '退款多久到账', refund)
  await publish('freight', '退货运费', '退货运费谁承担', freight)
  const graph = '/knowledge/ontology'
  const { nodes }: import('../ontology').Ontology = await post(graph + '/nodes', {
    type: 'policy',
    name: '退货规则',
  })
  const bridge = nodes.find((n) => n.name === '退货规则')!.id
  for (const [id, type] of [
    ['refund', 'references'],
    ['freight', 'appliesTo'],
  ]) {
    const from = nodes.find((n) => n.type === 'document' && n.ref === id)!.id
    await post(graph + '/edges', { from, to: bridge, type })
  }
  const { id } = await post('/sessions', { channel: 'chat', agentId: 'mia' })
  const text = '退款多久到账，退货运费谁承担？'
  await post('/sessions/' + id + '/messages', { text })
  const dialog = page.getByRole('dialog')
  const sources = dialog.getByRole('region', { name: '检索时来源' })
  const buttons = sources.getByRole('button')
  const show = async () => {
    await page.goto(prefix + '/studio#quality?tab=metrics')
    await page.locator('.tm-item').filter({ hasText: text }).click()
    await dialog.locator('.tt-row').filter({ hasText: 'knowledge.query' }).click()
    await expect(buttons).toHaveCount(2)
  }
  await show()
  await expect(buttons.nth(0)).toContainText('退款到账时间')
  await expect(buttons.nth(1)).toContainText('退货运费')
  await expect(sources.locator('.ke-location')).toHaveCount(2)
  await expect(sources.locator('q')).toHaveText([refund, freight])
  const paths = sources.locator('.kr-path')
  await expect(paths).toHaveText([/退货运费.*退货规则.*退款到账时间/, /退款到账时间.*退货规则.*退货运费/])
  await expect(paths.nth(1).getByLabel('反向关系')).toHaveCount(1)
  await buttons.nth(0).click()
  await expect(dialog.locator('article')).toContainText(refund)
  await show()
  await page.setViewportSize({ width: 360, height: 780 })
  expect(await sources.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await buttons.nth(1).click()
  await expect(dialog.locator('article')).toContainText(freight)
  await show()
  await publish('freight', '退货运费', '退货运费谁承担', '退货运费由客户承担。')
  await buttons.nth(1).click()
  await expect(dialog.getByRole('alert')).toContainText('线上知识已变更或撤回')
  await expect(dialog.locator('article')).toHaveCount(0)
})
