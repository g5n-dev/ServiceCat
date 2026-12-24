import { expect, test } from '@playwright/test'

test('宽屏快捷入口跨标注、评测、星图和轮次跳转，返回恢复草稿，交互不触发后台操作', async ({ page }) => {
  const writes: string[] = []
  await page.goto('/studio#overview')
  const strip = page.locator('.quick-space .workflow-jumps')
  await expect(strip).toBeVisible()
  page.on('request', (r) => {
    if (r.method() !== 'GET') writes.push(new URL(r.url()).pathname)
  })
  const jump = async (name: string) => {
    const button = strip.getByRole('button', { name: '快速前往' + name })
    await button.click()
    await expect(button).toHaveAttribute('aria-current', 'page')
  }
  await jump('训练标注')
  const prompt = page.locator('#ta-prompt')
  await prompt.fill('只留在当前标注中的内容')
  await jump('测试评估')
  await expect(page.locator('main .op-tools')).toBeVisible()
  await jump('知识星图')
  await expect(page.locator('main .ks-star').first()).toBeVisible()
  await jump('轮次观测')
  await expect(page.locator('main.content')).toHaveAttribute('data-tab', 'metrics')
  for (const tab of ['ontology', '', 'training']) {
    await page.goBack()
    await expect(page.locator('main.content')).toHaveAttribute('data-tab', tab)
  }
  await expect(prompt).toHaveValue('只留在当前标注中的内容')
  expect(writes).toEqual([])
})

test('搜索精确词直接回车进入，输入法合成及长按不触发，结果导航不让首条滚出可视区', async ({ page }) => {
  await page.goto('/studio#overview')
  await expect(page.locator('.cmd')).toBeVisible()
  for (const [term, name, hash] of [
    ['标注', '训练标注', 'quality?tab=training'],
    ['本体', '知识星图', 'knowledge?tab=ontology'],
    ['评测', '测试评估', 'evaluations'],
    ['轮次', '轮次观测', 'quality?tab=metrics'],
  ]) {
    await page.keyboard.press('Control+k')
    const field = page.locator('.command input')
    await expect(field).toBeFocused()
    await field.fill(term)
    const first = page.locator('.command .navlink').first()
    await expect(first).toContainText(name)
    await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    await field.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 })
    await field.dispatchEvent('keydown', { key: 'Enter', repeat: true })
    await expect(field).toBeFocused()
    await field.press('Enter')
    await expect.poll(() => new URL(page.url()).hash).toBe('#' + hash)
    await expect(page.locator('.command')).toHaveCount(0)
  }
  await page.keyboard.press('Control+k')
  const field = page.locator('.command input')
  await field.press('ArrowUp')
  await expect(page.locator('.command button').last()).toBeFocused()
  await page.keyboard.press('Home')
  await expect(field).toBeFocused()
  await field.fill('a')
  await expect(page.locator('.command .navlink').first()).toBeInViewport({ ratio: 1 })
  await field.fill('未曾出现的检索对象')
  await expect(page.locator('.command [role=status]')).toBeVisible()
  await field.press('Enter')
  await expect(field).toBeFocused()
})

test('移动端保留快捷入口，点按热区不收缩，减少动态即时生效', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/studio#overview')
  await expect(page.locator('.quick-space .workflow-jumps')).toBeHidden()
  const search = page.locator('.cmd')
  await search.click()
  const dialog = page.locator('dialog.command-dialog')
  await expect(dialog).toBeInViewport({ ratio: 1 })
  await dialog.getByRole('button', { name: '快速前往训练标注' }).click()
  await expect(page.locator('#ta-prompt')).toBeVisible()
  const route = page.locator('.route-arrival')
  await expect(route).toHaveCSS('animation-name', 'route-accent')
  await expect(route).toHaveCSS('pointer-events', 'none')
  const box = (await search.boundingBox())!
  await page.mouse.move(box.x + 1, box.y + box.height / 2)
  await page.mouse.down()
  await expect(search.locator('svg')).toHaveCSS('scale', '0.84')
  expect(await search.boundingBox()).toEqual(box)
  await page.mouse.up()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(route).toHaveCSS('animation-name', 'none')
  await page.mouse.down()
  await expect(search.locator('svg')).toHaveCSS('scale', 'none')
  await page.mouse.up()
  await expect(dialog).toHaveCSS('animation-name', 'none')
  await expect(dialog.locator('input')).toBeFocused()
})
