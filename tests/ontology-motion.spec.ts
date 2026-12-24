import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'

// Read the declared animation on the actual target, so a slow test worker
// cannot turn a short transition into a false failure.
test('星图联动限于指向的实体与直接连线，减弱动态保留选中和键盘反馈', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(prefix + '/studio#knowledge?tab=ontology')
  const graph = page.locator('.ks-body')
  const stars = graph.locator('.ks-star')
  const item = graph.locator('.ks-relation').first()
  await expect(item).toBeVisible()
  const id = await item.getAttribute('data-ks-node')
  const hover = graph.locator('.ks-star[data-highlight]')
  const path = graph.locator('.ks-path[data-highlight]')
  await item.hover()
  await expect(hover).toHaveAttribute('data-ks-node', id!)
  await expect(path.first()).toHaveAttribute('data-ks-node', id!)
  await expect(path.first()).toHaveCSS('animation-name', 'ks-trace')
  await expect(graph.locator('.ks-wave')).toHaveCSS('animation-iteration-count', '1')
  expect(await stars.count()).toBeLessThanOrEqual(22)
  expect(
    await graph
      .locator('.ks-star circle')
      .evaluateAll((nodes) => nodes.every((n) => getComputedStyle(n).filter === 'none')),
  ).toBeTruthy()
  const alternate = stars.nth(2)
  const alternateId = await alternate.getAttribute('data-ks-node')
  await alternate.focus()
  await expect(graph.locator('.ks-relation[data-highlight]').first()).toHaveAttribute(
    'data-ks-node',
    alternateId!,
  )
  const title = await alternate.getAttribute('aria-label')
  await page.keyboard.press('Enter')
  await expect(stars.and(page.locator('[aria-pressed="true"]'))).toHaveAttribute('aria-label', title!)
  await expect(graph.locator('.ks-wave')).toHaveCSS('animation-name', 'ks-select')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(graph.locator('.ks-wave')).toHaveCSS('animation-name', 'none')
  await item.focus()
  await expect(path.first()).toHaveCSS('animation-name', 'none')
  await expect(path.first()).toHaveCSS('stroke-width', '2.3px')
  await expect(hover).toHaveCount(1)
  const targetTitle = await hover.getAttribute('aria-label')
  await page.keyboard.press('Space')
  await expect(stars.and(page.locator('[aria-pressed="true"]'))).toHaveAttribute('aria-label', targetTitle!)
  await expect(graph.locator('.ks-wave')).toHaveCSS('animation-name', 'none')
  await expect(graph.locator('[data-highlight]')).toHaveCount(0)
})

test('知识星图与文档并行读取，文档到达前不能操作，其他页面不提前加载星图', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const calls: string[] = []
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.endsWith('/api/knowledge/ontology')) calls.push(r.url())
  })
  await page.goto(prefix + '/studio#knowledge?tab=tenant')
  await expect(page.locator('.kb-index')).toBeVisible()
  expect(calls).toEqual([])
  let release!: () => void
  const held = new Promise<void>((r) => {
    release = r
  })
  const requested = page.waitForRequest('**/api/knowledge')
  await page.route(
    '**/api/knowledge',
    async (route) => {
      await held
      await route.continue()
    },
    { times: 1 },
  )
  const graph = page.waitForResponse('**/api/knowledge/ontology', { timeout: 5000 })
  try {
    await page.locator('.kb-tabs').getByRole('button', { name: '知识星图' }).click()
    await requested
    expect((await graph).ok()).toBe(true)
    await expect(page.locator('main .ks-body')).toHaveCount(0)
    await expect(page.getByText('正在读取知识库…')).toBeVisible()
  } finally {
    release()
  }
  await expect(page.locator('.ks-star').first()).toBeVisible()
  expect(calls).toHaveLength(1)
})
