import { test, expect, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'

async function editor(page: Page, kind: string) {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#quality?tab=training')
  const desk = page.locator('.ta-page')
  await desk.locator('.ta-modes').getByRole('button', { name: kind }).click()
  await desk.locator('#ta-prompt').fill('可以帮忙查订单吗')
  return desk
}

test('两两偏好仅在按钮获焦时接受数字键，输入法与连按不能误保存', async ({ page }) => {
  const desk = await editor(page, 'Pairwise')
  const option = desk.locator('.tf-option')
  const text = desk.getByLabel('回答 A', { exact: true })
  await text.fill('订单')
  await text.press('3')
  await expect(text).toHaveValue('订单3')
  await expect(desk.locator('.tf-preferred')).toHaveCount(0)
  await desk.getByLabel('回答 B', { exact: true }).fill('正在查询')
  await option.first().focus()
  await option.first().dispatchEvent('keydown', { key: '2', isComposing: true })
  await expect(option.nth(1)).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.press('ArrowRight')
  await expect(option.nth(1)).toBeFocused()
  await page.keyboard.press('3')
  await expect(option.nth(2)).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('2')
  await expect(option.nth(1)).toHaveAttribute('aria-pressed', 'true')
  await expect(desk.locator('.tf-preferred textarea')).toHaveValue('正在查询')
  await text.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true })
  await text.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, repeat: true })
  await expect(desk.locator('.ta-status')).toHaveAttribute('data-state', 'dirty')
  await text.press('Control+Enter')
  await expect(desk.locator('.ta-status')).toHaveAttribute('data-state', 'saved')
  await expect(desk.locator('form h2')).toContainText('v1')
})

test('一次聚焦输入三项维度分数，名称编辑与单个回车不会触发提交', async ({ page }) => {
  const desk = await editor(page, 'Multi-dimensional')
  await desk.getByLabel('待评回复').fill('收到')
  await desk.getByLabel('维度名称 1').press('2')
  await expect(desk.locator('.tf-marks [aria-pressed=true]')).toHaveCount(0)
  await desk.getByLabel('维度名称 1').fill('共情')
  await desk.locator('.tf-marks button').first().focus()
  await page.keyboard.press('4')
  await expect(desk.getByRole('button', { name: '人设 4 分' })).toBeFocused()
  await page.keyboard.press('5')
  await page.keyboard.press('3')
  await expect(desk.locator('.tf-marks [aria-pressed=true]')).toHaveText(['4', '5', '3'])
  await desk.getByLabel('维度名称 2').press('Enter')
  await expect(desk.locator('.ta-status')).toHaveAttribute('data-state', 'dirty')
  await page.keyboard.press('Control+Enter')
  await expect(desk.locator('form h2')).toContainText('v1')
  await expect(desk.locator('.tf-marks [aria-pressed=true]')).toHaveText(['4', '5', '3'])
})

test('键盘移位保留候选内容和焦点，减少动态模式下无需补间动画', async ({ page }) => {
  const desk = await editor(page, 'Listwise')
  const answer = desk.getByLabel('回答 B', { exact: true })
  await answer.fill('乙')
  await desk.getByLabel('回答 A', { exact: true }).fill('甲')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  // Observe the real Web Animations calls, without timing-sensitive polling.
  await page.evaluate(() => {
    const animate = Element.prototype.animate
    Element.prototype.animate = function (...args) {
      const a = animate.apply(this, args)
      if (a.id === 'rank-swap') performance.mark('moved-card')
      return a
    }
  })
  const moves = () => page.evaluate(() => performance.getEntriesByName('moved-card').length)
  await answer.press('Alt+ArrowUp')
  await expect(desk.locator('.tf-order')).toHaveText('B > A')
  await expect(answer).toHaveValue('乙')
  await expect(answer).toBeFocused()
  expect(await moves()).toBe(2)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await answer.press('Alt+ArrowDown')
  expect(await moves()).toBe(2)
  await expect(desk.locator('.tf-order')).toHaveText('A > B')
  await expect(answer).toBeFocused()
  await expect(desk.locator('.tf-card textarea').first()).toHaveValue('甲')
})

test('评估用例用上下键浏览，Ctrl+Enter 只试跑，不覆盖试跑中的编辑', async ({ page }) => {
  await page.goto('/studio#evaluations')
  const rows = page.locator('.op-tests button.op-stack')
  await rows.first().focus()
  await page.keyboard.press('ArrowDown')
  await expect(rows.nth(1)).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: '编辑测试用例' })
  const text = dialog.getByLabel('用户输入')
  await text.fill('帮我查询昨天的订单')
  const trial = dialog.getByRole('button', { name: '试跑' })
  let resume!: () => void
  const held = new Promise<void>((r) => (resume = r))
  await page.route(
    '**/api/preview',
    async (route) => {
      await held
      await route.continue()
    },
    { times: 1 },
  )
  await text.press('Control+Enter')
  await expect(trial).toBeDisabled()
  await expect(text).toBeFocused()
  await text.fill('转人工客服')
  resume()
  await expect(trial).toBeEnabled()
  await expect(dialog.locator('.op-trial')).toHaveCount(0)
  await text.press('Control+Enter')
  await expect(dialog.locator('.op-trial code')).toContainText('human.transfer')
  await expect(text).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(rows.first()).not.toContainText('转人工客服')
})

test('大量用例汇总为三个比例段，保留各条结果和筛选', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/evaluations'
  const add = async (i: number) => {
    const data = {
      id: 'sample-' + i,
      agentId: 'mia',
      text: '转人工客服 ' + i,
      expected: i % 2 ? 'order.query' : 'human.transfer',
    }
    expect((await page.request.post(api, { data })).ok()).toBeTruthy()
  }
  for (let i = 0; i < 64; ++i) await add(i)
  const run = await page.request.post(api + '/run', { data: {} })
  expect(run.ok()).toBeTruthy()
  const results: { text: string; passed: boolean }[] = await run.json()
  const pass = results.filter((entry) => entry.passed).length
  const fail = results.length - pass
  await add(64)
  await page.goto(prefix + '/studio#evaluations')
  const strip = page.locator('.op-tests .op-strip i')
  await expect(strip).toHaveCount(3)
  expect(
    await strip.evaluateAll((parts) => parts.map((part) => Number(getComputedStyle(part).flexGrow))),
  ).toEqual([pass, fail, 1])
  const pager = page.getByRole('navigation', { name: '测试用例分页' })
  const next = pager.getByRole('button', { name: '下一页' })
  const rows = page.locator('.op-tests button.op-stack strong')
  // The strip summarizes the whole suite. Check every page for missing or
  // duplicated cases, including the untested case added after the run.
  async function verifyPages(expected: string[]) {
    const seen: string[] = []
    for (let offset = 0; offset < expected.length; offset += 20) {
      const end = Math.min(offset + 20, expected.length)
      await expect(pager.getByRole('status')).toHaveText(`${offset + 1}–${end} / ${expected.length}`)
      await expect(rows).toHaveCount(end - offset)
      seen.push(...(await rows.allTextContents()))
      if (end < expected.length) await next.click()
    }
    await expect(next).toBeDisabled()
    expect(seen.sort()).toEqual(expected.sort())
  }
  await verifyPages([...results.map((entry) => entry.text), '转人工客服 64'])
  await page.locator('.op-tests .op-tabs button').filter({ hasText: '未通过' }).click()
  await verifyPages(results.filter((entry) => !entry.passed).map((entry) => entry.text))
})
