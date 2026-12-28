import { expect, test, type Locator } from '@playwright/test'

async function checkPosition(input: Locator) {
  const tooltip = input.page().getByRole('tooltip')
  await expect(tooltip).toHaveText((await input.getAttribute('aria-valuetext'))!)
  const track = (await input.boundingBox())!
  const tip = (await tooltip.boundingBox())!
  const ratio = await input.evaluate(
    (node: HTMLInputElement) =>
      (node.valueAsNumber - Number(node.min)) / (Number(node.max) - Number(node.min)),
  )
  const x = track.x + track.width * ratio
  expect(Math.abs(tip.x + tip.width / 2 - x)).toBeLessThan(9)
  expect(tip.y + tip.height).toBeLessThan(track.y)
  expect(tip.x).toBeGreaterThanOrEqual(0)
  expect(tip.x + tip.width).toBeLessThanOrEqual(input.page().viewportSize()!.width)
}

test('滑杆浮签跟随数值，离开、拖出松手、按 Escape 或失焦时收起', async ({ page }) => {
  await page.goto('/studio#quality?tab=policy')
  const input = page.getByRole('slider', { name: '最低置信度' })
  const tip = page.getByRole('tooltip')
  await input.hover()
  await checkPosition(input)
  await page.keyboard.press('Escape')
  await expect(tip).toHaveCount(0)
  await page.mouse.move(0, 0)
  await input.hover()
  await checkPosition(input)
  await page.mouse.move(0, 0)
  await expect(tip).toHaveCount(0)
  await input.hover()
  const box = (await input.boundingBox())!
  await page.mouse.down()
  await page.mouse.move(box.x + box.width + 25, box.y - 35, { steps: 6 })
  await expect(tip).toHaveText('100%')
  await checkPosition(input)
  await page.mouse.up()
  await expect(tip).toHaveCount(0)
  await input.press('Home')
  await expect(tip).toHaveText('0%')
  await checkPosition(input)
  await input.press('End')
  await input.press('ArrowLeft')
  await expect(tip).toHaveText('99%')
  await checkPosition(input)
  await input.press('Escape')
  await expect(tip).toHaveCount(0)
  await input.press('Tab')
  await page.keyboard.press('Shift+Tab')
  await expect(input).toBeFocused()
  await checkPosition(input)
  await page.keyboard.press('Tab')
  await expect(tip).toHaveCount(0)
})

test('回放对话框中的滑杆按步骤显示浮签，关闭后无残留', async ({ page }) => {
  await page.goto('/studio#trace/SC-8216')
  await page.getByRole('button', { name: '会话回放', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const input = dialog.getByRole('slider', { name: '回放进度' })
  await input.hover()
  await expect(dialog.getByRole('tooltip')).toHaveText(/^1 \/ \d+$/)
  await input.press('ArrowRight')
  await expect(dialog.getByRole('tooltip')).toHaveText(/^2 \/ \d+$/)
  await checkPosition(input)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('tooltip')).toHaveCount(0)
})

test.describe('触屏调整', () => {
  test.use({ hasTouch: true, viewport: { width: 375, height: 760 }, reducedMotion: 'reduce' })
  test('触摸松手后浮签消失，键盘调整保留各自的计量单位', async ({ page }) => {
    await page.goto('/studio#voice?tab=interruptions')
    const amplitude = page.getByRole('slider', { name: '峰值' })
    const tip = page.getByRole('tooltip')
    await amplitude.tap()
    await expect(tip).toHaveCount(0)
    await amplitude.press('Home')
    await expect(tip).toHaveText('0.003 RMS')
    await amplitude.press('ArrowRight')
    await expect(tip).toHaveText('0.004 RMS')
    await checkPosition(amplitude)
    const duration = page.getByRole('slider', { name: '时长', exact: true })
    await duration.hover()
    await checkPosition(duration)
    await duration.press('Home')
    await expect(tip).toHaveText('20 ms')
    await duration.press('End')
    await expect(tip).toHaveText('2400 ms')
    await checkPosition(duration)
  })
})

test('同一浮签支持策略、A/B、执行延迟与声学滑杆，各自使用对应单位', async ({ page }) => {
  const tip = page.locator('.range-tip')
  await page.goto('/studio#policies')
  await page.getByRole('slider', { name: '最低置信度' }).first().press('End')
  await expect(tip).toHaveText('100%')
  await page.goto('/studio#quality?tab=ab')
  await page.getByRole('slider', { name: 'B 组分配比例' }).press('Home')
  await expect(tip).toHaveText('10%')
  await page.goto('/studio#simulator')
  await page.getByRole('button', { name: '交互设置', exact: true }).click()
  const latency = page.getByRole('dialog').getByRole('slider', { name: /附加执行延迟/ })
  await latency.press('End')
  await expect(tip).toHaveText('10000 ms')
  await page.keyboard.press('Escape')
  await expect(tip).toHaveCount(0)
  await expect(latency).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(latency).toHaveCount(0)
  await page.goto('/studio#voice?tab=interruptions')
  for (const [name, text] of [
    ['续话阈值比例', '0.5 ×'],
    ['起话阈值', '0.003 RMS'],
    ['连续起话时长', '20 ms'],
  ]) {
    const slider = page.getByRole('slider', { name, exact: true })
    await slider.press('Home')
    await expect(tip).toHaveText(text)
    await expect(slider).toHaveAttribute('aria-valuetext', text)
  }
})
