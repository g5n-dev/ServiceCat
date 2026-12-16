import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'

const views = {
  stars: { url: 'knowledge?tab=ontology', canvas: '.ks-space', select: '实体类型' },
  flow: { url: 'flow/order-service', canvas: '.st-canvas .react-flow', select: '当前流程' },
  dag: { url: 'evaluations?tab=evidence', canvas: '.ev-graph-canvas', select: '基准批次' },
} as const
type View = keyof typeof views

async function setup(page: Page) {
  const password = randomUUID()
  const slug = 'graphs-' + password.slice(0, 8)
  const base = '/t/' + slug
  async function post(path: string, data: unknown) {
    const response = await page.request.post(path, { data })
    expect(response.ok(), path).toBeTruthy()
  }
  await post('/api/tenants', { slug, name: '画布验收', password })
  await post(base + '/api/auth/login', { name: 'admin', password })
  for (const run of ['参照', '候选清单-较长文字用于验证小屏文本换行与边界']) {
    await post(base + '/api/evidence/import', { run, rows: [{ sampleId: 'pair', responseMs: 320 }] })
  }
  return base + '/studio#'
}

// Resolve the theme's color-mix() and shadow tokens via the same CSS engine as
// the actual components. Equal token strings alone do not imply equal rendering.
function palette(page: Page) {
  return page.evaluate(() => {
    const ref = document.createElement('div')
    ref.style.cssText =
      'position:absolute;visibility:hidden;background:var(--graph-surface);color:var(--accent);border:1px solid var(--line);border-radius:var(--graph-radius);box-shadow:var(--graph-focus);outline:1px solid var(--panel);text-decoration-color:var(--tint)'
    document.body.append(ref)
    const css = getComputedStyle(ref)
    const tokens = {
      surface: css.backgroundColor,
      accent: css.color,
      panel: css.outlineColor,
      line: css.borderTopColor,
      radius: css.borderTopLeftRadius,
      focus: css.boxShadow,
      tint: css.textDecorationColor,
    }
    ref.remove()
    return tokens
  })
}
async function zoom(page: Page) {
  const toolbar = page.locator('.graph-zoom')
  const value = toolbar.locator('.graph-zoom-value')
  const reset = async () => {
    await value.click()
    await expect(value).toHaveText('100%')
  }
  await reset()
  const change = toolbar.getByRole('button', { name: '放大' })
  await change.focus()
  await page.keyboard.press('Enter')
  await expect(value).toHaveText('120%')
  await toolbar.getByRole('button', { name: '缩小' }).click()
  await expect(value).toHaveText('100%')
  await change.click()
  await reset()
}

test('四种皮肤与明暗切换同步更新星图、流程图和评测链路的底色、缩放与激活态', async ({ page, context }) => {
  const base = await setup(page)
  const [flow, dag] = await Promise.all([context.newPage(), context.newPage()])
  const screens = [
    [page, 'stars'],
    [flow, 'flow'],
    [dag, 'dag'],
  ] as const
  await Promise.all(
    screens.map(async ([p, view]) => {
      await p.goto(base + views[view].url)
      await expect(p.locator(views[view].canvas)).toBeVisible()
    }),
  )
  const star = page.locator('.ks-star[aria-pressed="false"]').first()
  const name = await star.getAttribute('aria-label')
  await star.focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('.ks-star[aria-pressed="true"]')).toHaveAttribute('aria-label', name!)
  const node = flow.locator('.react-flow__node[data-id="start"]')
  // React Flow hides each node until its first ResizeObserver measurement.
  // The canvas can already be visible while focus() would still target the body.
  await expect(node).toBeVisible()
  await node.focus()
  await expect(node).toBeFocused()
  await flow.keyboard.press('Enter')
  await expect(node.locator('.st-node')).toHaveClass(/is-selected/)
  const metric = dag.locator('.ev-node[data-stage="生成"]')
  await metric.focus()
  await dag.keyboard.press('Enter')
  await expect(metric).toHaveAttribute('aria-pressed', 'true')

  await page.getByRole('button', { name: '外观与语言' }).click()
  const accents = new Set<string>()
  const surfaces = new Set<string>()
  for (const [theme, mode] of Object.entries({ light: '浅色', dark: '深色' })) {
    await page.getByRole('radio', { name: mode }).check()
    for (const [skin, label] of Object.entries({
      emerald: '翡翠',
      blue: '海蓝',
      violet: '紫罗兰',
      amber: '琥珀',
    })) {
      await page.getByRole('radio', { name: label }).check()
      const tokens = await palette(page)
      accents.add(tokens.accent)
      surfaces.add(tokens.surface)
      await Promise.all(
        screens.map(async ([p, view]) => {
          await expect(p.locator('html')).toHaveAttribute('data-theme', theme)
          await expect(p.locator('html')).toHaveAttribute('data-skin', skin)
          await expect(p.locator(views[view].canvas)).toHaveCSS('background-color', tokens.surface)
          if (view !== 'dag') {
            const zoom = p.locator('.graph-zoom')
            await expect(zoom).toHaveCSS('background-color', tokens.panel)
            await expect(zoom).toHaveCSS('border-top-color', tokens.line)
            await expect(zoom).toHaveCSS('display', 'flex')
          }
        }),
      )
      for (const item of [node.locator('.st-node'), metric]) {
        await expect(item).toHaveCSS('border-top-color', tokens.accent)
        await expect(item).toHaveCSS('border-radius', tokens.radius)
        await expect(item).toHaveCSS('box-shadow', tokens.focus)
      }
      await expect(metric).toHaveCSS('background-color', tokens.tint)
      await expect(dag.locator('.ev-graph-canvas path[stroke-width="2"]').first()).toHaveCSS(
        'stroke',
        tokens.accent,
      )
      await expect(page.locator('.ks-space path[stroke-width="1.25"]').first()).toHaveCSS(
        'stroke',
        tokens.accent,
      )
    }
  }
  expect(accents.size).toBe(8)
  expect(surfaces.size).toBe(2)
  await page.keyboard.press('Escape')
  await zoom(page)
  await zoom(flow)
  await flow.getByRole('button', { name: '适应画布' }).click()
  await expect(node).toBeInViewport()
  await Promise.all([flow.close(), dag.close()])
})

async function checkSelect(page: Page, view: View) {
  const field = page.getByRole('combobox', { name: views[view].select, exact: true })
  const tokens = await palette(page)
  await field.focus()
  await expect(field).toBeFocused()
  await expect(field).toHaveCSS('border-top-color', tokens.accent)
  const custom = await page.evaluate(
    () =>
      CSS.supports('appearance', 'base-select') &&
      matchMedia('(pointer:fine) and (forced-colors:none)').matches,
  )
  if (!custom) {
    await expect(field).not.toHaveCSS('appearance', 'base-select')
    return
  }
  await expect(field).toHaveCSS('appearance', 'base-select')
  await field.click()
  await expect(field.locator('option:checked')).toBeVisible()
  await expect(field.locator('option:checked')).toHaveCSS('color', tokens.accent)
  const geometry = await field.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const option = el.querySelector('option:checked')!.getBoundingClientRect()
    return {
      open: el.matches(':open'),
      panel: getComputedStyle(el, '::picker(select)').backgroundColor,
      field: box.width,
      option: option.width,
      left: option.left,
      right: option.right,
      viewport: innerWidth,
    }
  })
  expect(geometry.open).toBe(true)
  expect(geometry.panel).toBe(tokens.panel)
  expect(geometry.field, views[view].select).toBeGreaterThanOrEqual(88)
  expect(geometry.option, views[view].select).toBeGreaterThanOrEqual(88)
  expect(geometry.left).toBeGreaterThanOrEqual(0)
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewport + 1)
  await page.keyboard.press('Escape')
  await expect(field).toBeFocused()
  if (view === 'stars') {
    const initial = await field.inputValue()
    await field.click()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await expect(field).not.toHaveValue(initial)
    await expect(page.locator('.ks aside .ks-item').first()).toBeVisible()
  }
}

test('三处下拉框支持聚焦、实际展开、键盘选择与退出，小屏不越界', async ({ page }) => {
  const base = await setup(page)
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: width === 320 ? 660 : 900 })
    for (const view of Object.keys(views) as View[]) {
      await page.goto(base + views[view].url)
      const canvas = page.locator(views[view].canvas)
      await expect(canvas).toBeVisible()
      if (width === 320 && view === 'stars') {
        await page.getByRole('button', { name: '外观与语言' }).click()
        await page.getByRole('radio', { name: '深色' }).check()
        await page.getByRole('radio', { name: '海蓝' }).check()
        await page.keyboard.press('Escape')
      }
      await checkSelect(page, view)
      await expect
        .poll(() =>
          canvas.evaluate((el) => {
            const box = el.getBoundingClientRect()
            return box.left >= -1 && box.right <= innerWidth + 1
          }),
        )
        .toBe(true)
      if (view === 'dag') {
        await expect(canvas).toHaveAttribute('data-vertical', String(width === 320))
        await expect(canvas.locator('.ev-node').first()).toBeVisible()
        expect(
          await canvas.evaluate((el) => {
            const box = el.getBoundingClientRect()
            return [...el.querySelectorAll('.ev-node')].every((n) => {
              const item = n.getBoundingClientRect()
              return item.left >= box.left - 1 && item.right <= box.right + 1 && item.bottom <= box.bottom + 1
            })
          }),
        ).toBe(true)
      } else {
        await expect(page.locator('.graph-zoom')).toBeInViewport({ ratio: 0.98 })
      }
    }
  }
})

test.describe('触屏手机', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  test('保留平台原生选择器，星图可缩放且不遮盖范围标签', async ({ page }) => {
    await page.goto('/studio#' + views.stars.url)
    const field = page.getByRole('combobox', { name: '实体类型' })
    await expect(field).not.toHaveCSS('appearance', 'base-select')
    await field.selectOption({ index: 1 })
    await expect(page.locator('.ks aside .ks-item').first()).toBeVisible()
    const zoom = page.locator('.graph-zoom')
    const scope = page.locator('.ks-scope')
    const bounds = await scope.boundingBox()
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual((await zoom.boundingBox())!.x)
    await zoom.getByRole('button', { name: '放大' }).tap()
    await expect(zoom.locator('.graph-zoom-value')).toHaveText('120%')
    await zoom.locator('.graph-zoom-value').tap()
    await expect(zoom.locator('.graph-zoom-value')).toHaveText('100%')
  })
})
