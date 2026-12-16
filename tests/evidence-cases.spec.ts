import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { EvidenceReport } from '../evidence'
import type { RuleHistory } from '../evidenceRules'
import type { Review } from '../replyChecks'

async function prepare(page: Page) {
  const password = randomUUID()
  const slug = 'cases-' + password.slice(0, 8)
  const root = '/t/' + slug
  const api = root + '/api/evidence'
  async function post<T>(path: string, data: unknown): Promise<T> {
    const reply = await page.request.post(path, { data })
    expect(reply.ok(), path + ' ' + reply.status()).toBeTruthy()
    return reply.json()
  }
  await post('/api/tenants', { slug, name: '规则样本对比验收', password })
  await post(root + '/api/auth/login', { name: 'admin', password })
  const check = { id: randomUUID(), name: '到账日期', type: 'includes', value: '明天' }
  const before = (
    await post<RuleHistory>(api + '/rules/publish', {
      base: null,
      gates: [],
      checks: [check],
      note: '按旧话术',
    })
  ).versions[0]
  const latest = (
    await post<RuleHistory>(api + '/rules/publish', {
      base: before.id,
      note: '新时限',
      checks: [
        { ...check, value: '今天' },
        { id: randomUUID(), name: '专业性', type: 'ai', threshold: 75, value: '清楚给出时限' },
      ],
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
  ).versions[0]
  const load = async (run: string, other: boolean) => {
    const rows = [
      ...Array.from({ length: 101 }, (_, i) => ({
        sampleId: 'paired-' + i,
        reply: '今天',
        expectedReply: '今天',
      })),
      {
        sampleId: 'case-late',
        userText: '第几天到账',
        reply: other ? '明天到账' : '今天到账',
        expectedReply: '今天到账',
      },
      { sampleId: 'case-conflict', reply: '今天到账', expectedReply: other ? '明天到账' : '今天到账' },
      { sampleId: other ? 'only-B' : 'only-A', reply: '今天' },
    ]
    return (await post<{ report: EvidenceReport }>(api + '/import', { run, rows })).report
  }
  await load('原版', false)
  const b = await load('新版', true)
  const [saved] = await post<Review[]>(api + '/reviews/run', {
    run: '新版',
    revision: b.run.revision,
    version: latest.id,
    samples: [b.a.find((s) => s.data.sampleId === 'case-late')!.id],
  })
  await post(api + '/reviews/override', { id: saved.id, status: 'pass', reason: '已单独通知用户' })
  await page.goto(root + '/studio#evaluations?tab=evidence')
  await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue('原版')
  const hub = page.getByRole('dialog', { name: '规则样本对比' })
  const result = hub.locator('.ec-pair')
  const open = () => page.locator('.er-bar').getByRole('button', { name: '规则样本对比' }).click()
  return { before, hub, result, open, post, api }
}

test('发布规则可查全部样本、双侧差异和质检依据，聚合门槛排除标注冲突', async ({ page }) => {
  const { hub, result, open } = await prepare(page)
  const writes: string[] = []
  const reads: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'GET' && r.url().includes('/evidence/reviews?')) reads.push(r.url())
    if (r.method() === 'POST' && r.url().includes('/evidence/')) writes.push(r.url())
  })
  await open()
  await expect(hub.getByRole('button', { name: '全部样本 105' })).toBeVisible()
  await hub.getByText('查看检查标准').click()
  await expect(hub.locator('.rc-check')).toContainText('必须包含任一话术')
  await expect(hub.locator('.rc-check')).toContainText('今天')
  await hub.getByRole('button', { name: '通过转未通过 1' }).click()
  await expect(result).toHaveCount(1)
  await expect(result).toContainText('case-late')
  await result.locator('summary').click()
  const a = result.locator('.ec-detail').first(),
    b = result.locator('.ec-detail').last()
  await expect(a).toContainText('今天到账')
  await expect(a).toContainText('本地预检')
  await expect(b).toContainText('明天到账')
  await expect(b).toContainText('已存质检')
  await expect(b).toContainText('整条回复人工复核 · 通过 · 已单独通知用户')
  await expect(result.locator('summary')).toContainText('A 通过 → B 未通过')
  await hub.getByRole('button', { name: '未关联 2' }).click()
  await expect(result).toHaveCount(2)
  await hub.getByRole('searchbox').fill('only-B')
  await expect(result).toHaveCount(1)
  await expect(result).toContainText('A — → B 通过')
  await hub.getByLabel('选择对比规则').selectOption('1')
  await expect(hub.getByRole('searchbox')).toHaveValue('only-B')
  await expect(result).toHaveCount(1)
  await expect(result).toContainText('A — → B 待判定')
  await hub.getByRole('searchbox').clear()
  await expect(hub.getByRole('button', { name: '待判定 105' })).toBeVisible()
  await expect(hub.getByRole('button', { name: '结论变化 0' })).toBeVisible()
  await hub.getByLabel('选择对比规则').selectOption('2')
  await expect(hub.locator('.ec-banner')).toContainText('n=102')
  await expect(hub.getByRole('button', { name: '全部样本 102' })).toBeVisible()
  await expect(hub.getByRole('button', { name: /未通过/ })).toHaveCount(0)
  await hub.getByRole('button', { name: '指标退步 1' }).click()
  await expect(result).toHaveCount(1)
  await expect(result).toContainText('case-late')
  await expect(result).toContainText('Δ -100 百分点')
  expect(writes).toEqual([])
  expect(reads).toHaveLength(2)
})

test('历史版与草稿按自己的规则预览，旧记录和整条回复结论不跨版本或批次修订', async ({ page }) => {
  const { before, hub, result, post, api, open } = await prepare(page)
  await page.setViewportSize({ width: 320, height: 568 })
  await page.locator('[data-edit-rules]').click()
  const dialog = page.getByRole('dialog', { name: '评测规则', exact: true })
  await dialog.getByRole('button', { name: '版本历史' }).click()
  await dialog.getByLabel('选择版本').selectOption(before.id)
  await dialog.getByRole('button', { name: '到账日期' }).click()
  await hub.getByRole('searchbox').fill('第几天')
  await expect(result).toHaveCount(1)
  await expect(result.locator('summary')).toContainText('A 未通过 → B 通过')
  await result.locator('summary').click()
  await expect(result.locator('.ec-detail')).toHaveCount(2)
  await expect(result).not.toContainText('已单独通知用户')
  expect(await hub.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(dialog.getByLabel('选择版本')).toHaveValue(before.id)
  await dialog.getByRole('button', { name: '恢复为草稿' }).click()
  await dialog.getByLabel('检查内容').fill('后天')
  await dialog.getByRole('button', { name: '到账日期' }).click()
  await expect(hub.locator('.ec-rule')).toContainText('草稿预览')
  await expect(hub.getByRole('button', { name: '未通过 105' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog.getByLabel('检查内容')).toHaveValue('后天')
  await post(api + '/import', { run: '新版', rows: [{ sampleId: 'case-new', reply: '新样本' }] })
  await page.reload()
  await open()
  await hub.getByRole('searchbox').fill('case-late')
  await result.locator('summary').click()
  await expect(result.locator('.ec-detail').last()).toContainText('本地预检')
  await expect(result).not.toContainText('已单独通知用户')
})
