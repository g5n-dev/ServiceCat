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
  await page.keyboard.press('Space')
  await expect(graph.locator('.ks-wave')).toHaveCSS('animation-name', 'none')
  await expect(graph.locator('.ks-body [data-highlight]')).toHaveCount(0)
})
