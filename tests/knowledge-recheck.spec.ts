import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { SearchExplanation } from '../knowledge'

async function shot(page: Page, name: string) {
  const dir = process.env.SERVICECAT_RECHECK_SHOTS
  if (dir) await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
}

async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const base = prefix + '/api/knowledge'
  const slug = randomUUID().slice(0, 8)
  const topic = '云芽权益' + slug
  const platform = '/api/knowledge/platform/documents/' + slug
  const local = (id: string) => base + '/tenant/documents/' + slug + '-' + id
  const put = async (path: string, title: string, content: string, extra = {}) => {
    const r = await page.request.put(path, {
      data: { title, content, keywords: [topic], publish: true, ...extra },
    })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const search = async (): Promise<SearchExplanation> => {
    const response = page.waitForResponse((r) => r.url().endsWith(base + '/search'))
    await button('检索').click()
    const result = await response
    expect(result.ok()).toBeTruthy()
    return result.json()
  }
  const openSearch = async () => {
    await page.goto(prefix + '/studio#knowledge?tab=search')
    await page.getByLabel('模拟问题').fill(topic)
  }
  const openList = async () => {
    await page.goto(prefix + '/studio#knowledge')
  }
  return { button, base, topic, slug, platform, local, put, search, openSearch, openList }
}

test('搜索同题后编辑首个产品，返回时不把其他产品误当成原对照', async ({ page }) => {
  const { button, local, put, openList } = await setup(page)
  for (const [i, title] of ['云芽耳机保修', '云芽音箱保修'].entries()) {
    await put(local(i + 'a'), title, '保修一年。')
    await put(local(i + 'b'), title, '保修两年。')
  }
  await openList()
  const compare = button('同题核查')
  await expect(compare).toContainText('2')
  await compare.click()
  const modal = page.getByRole('dialog', { name: '同题知识核查' })
  const query = modal.getByLabel('搜索差异')
  const cards = modal.getByRole('article')
  await query.fill('不存在的产品')
  await expect(modal).toContainText('没有符合条件的差异')
  await expect(cards).toHaveCount(0)
  await query.clear()
  await expect(cards).toHaveCount(2)
  await query.fill('云芽')
  await expect(cards).toHaveCount(2)
  const first = await cards.first().locator('.kc-title').innerText()
  const other = await cards.last().locator('blockquote').innerText()
  await cards.first().getByRole('button', { name: '编辑知识' }).click()
  const editor = page.getByRole('dialog', { name: '编辑知识' })
  await expect(editor.getByLabel('知识标题')).toHaveValue(first)
  await editor.getByLabel('知识正文').fill(other)
  await editor.getByRole('button', { name: '发布知识' }).click()
  await expect(query).toHaveValue('云芽')
  await expect(modal.locator('.kc-list button')).toHaveCount(1)
  await expect(modal).toContainText('所选版本已变化')
  await expect(cards).toHaveCount(0)
  await shot(page, 'changed-pair')
  await modal.locator('.kc-list button').click()
  await expect(cards.first().locator('.kc-title')).not.toHaveText(first)
})

test('退回核查页时旧编辑器最后一次输入不会覆盖原页面的访问状态', async ({ page }) => {
  const { button, local, put, openList } = await setup(page)
  for (const [id, text] of [
    ['a', '保修一年。'],
    ['b', '保修两年。'],
  ])
    await put(local(id), '云芽音箱保修', text)
  await openList()
  await button('同题核查').click()
  const modal = page.getByRole('dialog', { name: '同题知识核查' })
  await modal.getByLabel('搜索差异').fill('云芽音箱')
  await modal.getByRole('article').first().getByRole('button', { name: '编辑知识' }).click()
  // Force an outgoing-page render after popstate but before hashchange.
  await page.getByLabel('知识正文').evaluate((field) => {
    window.addEventListener(
      'popstate',
      () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        setter.call(field, '编辑中')
        field.dispatchEvent(new Event('input', { bubbles: true }))
      },
      { once: true },
    )
  })
  await page.goBack()
  await expect(modal.getByLabel('搜索差异')).toHaveValue('云芽音箱')
  await expect(modal.getByRole('article')).toHaveCount(2)
  await expect(page.getByLabel('知识正文')).toHaveCount(0)
})

test('租户停留检索页时平台新增命中，重复查询不应永远提示结果过期', async ({ page }) => {
  const { topic, platform, put, search, openSearch, base } = await setup(page)
  try {
    await openSearch()
    expect((await search()).hits).toHaveLength(0)
    let reads = 0
    page.on('request', (r) => {
      if (r.url().endsWith(base)) reads++
    })
    await put(platform, topic, '平台最新政策')
    expect((await search()).hits[0].scope).toBe('platform')
    await expect(page.locator('.kb-hit')).toContainText('平台最新政策')
    await expect(page.locator('.kb-hit').getByText('首选', { exact: true })).toBeVisible()
    expect(reads).toBe(1)
    await search()
    await expect(page.locator('.kb-test')).not.toContainText('请重新检索')
    expect(reads).toBe(1)
    await expect(page.locator('.kb-hit').getByRole('button', { name: '编辑草稿' })).toHaveCount(0)
  } finally {
    await page.request.delete(platform)
  }
})

test('检索页保持打开，原来没有结果，聚焦刷新后要提示新发布的可用知识', async ({ page }) => {
  const { topic, platform, put, search, openSearch, base } = await setup(page)
  try {
    await openSearch()
    expect((await search()).hits).toHaveLength(0)
    async function refocus() {
      const refresh = page.waitForResponse((r) => r.url().endsWith(base))
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      const response = await refresh
      expect(response.ok()).toBeTruthy()
      return response.json()
    }
    await put(platform, topic, '未正式上线', { publish: false })
    expect(JSON.stringify(await refocus())).not.toContain('未正式上线')
    await expect(page.locator('.kb-test')).not.toContainText('请重新检索')
    await put(platform, topic, '新的平台权益')
    await refocus()
    await expect(page.locator('.kb-test')).toContainText('请重新检索')
    await expect(page.locator('.kb-test')).not.toContainText('没有命中已发布的知识')
    await shot(page, 'previous-empty')
  } finally {
    await page.request.delete(platform)
  }
})

test('核对时平台再次更新，保留结果并提示重查，读取失败只重试库快照', async ({ page }) => {
  const { topic, platform, put, search, openSearch, base, button } = await setup(page)
  try {
    await openSearch()
    expect((await search()).hits).toHaveLength(0)
    await put(platform, topic, '首版政策')
    let reads = 0,
      queries = 0
    page.on('request', (r) => {
      if (r.url().endsWith(base + '/search')) queries++
    })
    await page.route('**' + base, async (route) => {
      reads++
      if (reads === 1) await put(platform, topic, '二版政策')
      if (reads === 2) return route.abort('failed')
      await route.continue()
    })
    await search()
    const panel = page.locator('.kb-test')
    const primary = panel.getByText('首选', { exact: true })
    await expect(panel).toContainText('首版政策')
    await expect(panel).toContainText('请重新检索')
    expect([queries, reads]).toEqual([1, 1])
    await shot(page, 'recheck-race')
    await search()
    await expect(panel).toContainText('二版政策')
    await expect(primary).toBeVisible()
    await put(platform, topic, '三版政策')
    await search()
    await expect(button('重试核对')).toBeVisible()
    await expect(panel).toContainText('三版政策')
    await button('重试核对').click()
    await expect(primary).toBeVisible()
    expect([queries, reads]).toEqual([3, 3])
  } finally {
    await page.request.delete(platform)
  }
})

test('停留在检索页跨过复核期限，原排序和鲜度明确标为旧结果', async ({ page }) => {
  const { topic, local, put, search, openSearch } = await setup(page)
  await put(local('aging'), topic, '当天政策', {
    sourceUpdatedAt: Date.now() - 86400000 + 45000,
    reviewAfterDays: 1,
  })
  await page.clock.install()
  await openSearch()
  expect((await search()).hits[0].freshnessPenalty).toBe(0)
  await expect(page.locator('.kb-hit').getByText('首选', { exact: true })).toBeVisible()
  await page.clock.fastForward(65000)
  await expect(page.locator('.kb-test')).toContainText('请重新检索')
  await expect(page.locator('.kb-hit')).toContainText('检索时首选')
})
