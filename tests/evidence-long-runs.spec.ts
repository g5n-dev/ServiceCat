import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'

const base = 'release-customer-support-southeast-asian-store-feature-v2.0-'
const prod = base + 'prod'
const trial = base + 'test'
const short = 'QA'

async function screenshot(page: Page, name: string) {
  const dir = process.env.SERVICECAT_RUN_SHOTS
  if (dir) await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
}

test.beforeEach(async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  for (const run of [short, prod, trial]) {
    const result = await page.request.post(prefix + '/api/evidence/import', {
      data: { run, rows: [{ sampleId: 'SC-1', userText: '何时发货', reply: '今天' }] },
    })
    expect(result.ok()).toBeTruthy()
  }
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  await expect(page.getByRole('combobox', { name: '基准批次', exact: true })).toHaveValue(prod)
  await expect(page.getByRole('combobox', { name: '对比批次', exact: true })).toHaveValue(trial)
})

async function checkNames(page: Page, a: string, b: string) {
  const bar = page.locator('.ev-runs')
  const captions = bar.locator('.ev-run-caption')
  await expect(captions).toHaveCount(2)
  await expect(captions.locator('.ev-run-name')).toHaveText([a, b])
  await expect(captions.locator('mark')).toHaveText([a.slice(base.length), b.slice(base.length)])
  // Check painted text fragments, not just the option text (which exists even when clipped).
  for (const label of await captions.all()) {
    await expect(label).toBeVisible()
    await expect(label.locator('svg')).toBeVisible()
    expect(
      await label.evaluate((node) => {
        const box = node.getBoundingClientRect()
        const icon = node.querySelector('svg')!.getBoundingClientRect()
        const range = document.createRange()
        range.selectNodeContents(node.firstElementChild!)
        return (
          box.left >= 0 &&
          box.right <= window.innerWidth &&
          node.scrollWidth <= node.clientWidth + 1 &&
          [...range.getClientRects()].every(
            (r) => r.left >= box.left && r.right <= icon.left && r.top >= box.top && r.bottom <= box.bottom,
          )
        )
      }),
    ).toBe(true)
  }
  expect(await bar.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  expect(
    await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])),
  ).not.toContain(base)
}

test('同前缀长批次在交换和缩放后可辨认，保留原生键盘选项、短名称和空对比', async ({ page }) => {
  const a = page.getByRole('combobox', { name: '基准批次', exact: true })
  const b = page.getByRole('combobox', { name: '对比批次', exact: true })
  const swap = page.getByRole('button', { name: '交换基准与对比', exact: true })
  await checkNames(page, prod, trial)
  await screenshot(page, 'runs-desktop')
  await swap.click()
  await expect(a).toHaveValue(trial)
  await expect(b).toHaveValue(prod)
  await page.setViewportSize({ width: 320, height: 568 })
  await checkNames(page, trial, prod)
  await screenshot(page, 'runs-mobile')
  await page.setViewportSize({ width: 1440, height: 900 })
  await checkNames(page, trial, prod)
  await swap.focus()
  await page.keyboard.press('Tab')
  await expect(b).toBeFocused()
  if ((await b.evaluate((node) => getComputedStyle(node).appearance)) === 'base-select') {
    await page.keyboard.press('Space')
    await expect(b.locator('option:checked')).toBeVisible()
    await expect(b.locator('option:checked')).toHaveText(prod + ' · 1 条样本')
    await screenshot(page, 'runs-keyboard')
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await expect(b).toBeFocused()
  } else await b.selectOption(short)
  await expect(b).toHaveValue(short)
  const caption = page.locator('.ev-run-caption').last()
  await expect(caption).toHaveText(short + ' · 1 条样本')
  await expect(page.locator('.ev-run-caption mark')).toHaveCount(0)
  expect(await caption.evaluate((el) => el.clientHeight)).toBeLessThanOrEqual(36)
  await a.selectOption(short)
  await expect(b).toHaveValue('')
  await expect(caption).toHaveText('仅分析基准批次')
  await expect(swap).toBeDisabled()
})

test.describe('触屏批次选择器', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 568 } })

  test('英文深色窄屏完整显示名称、计数与箭头，切换对比后不残留旧名称', async ({ page }) => {
    await page.getByRole('button', { name: '外观与语言' }).click()
    await page.getByRole('radio', { name: '深色', exact: true }).check()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('combobox', { name: 'Baseline run', exact: true })).toHaveValue(prod)
    const b = page.getByRole('combobox', { name: 'Comparison run', exact: true })
    await expect(b).toHaveValue(trial)
    await checkNames(page, prod, trial)
    await expect(page.locator('.ev-run-caption small')).toHaveText(['· 1 sample', '· 1 sample'])
    await screenshot(page, 'runs-mobile-en-dark')
    await b.selectOption('')
    await expect(page.locator('.ev-run-caption').last()).toHaveText('Baseline only')
    await b.selectOption(trial)
    await checkNames(page, prod, trial)
  })
})
