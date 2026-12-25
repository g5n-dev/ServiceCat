import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { PerformanceReport } from '../performanceSamples'

function report(time: number): PerformanceReport {
  return {
    intervalMs: 5000,
    exporter: 'off',
    traceRatio: 0,
    samples: Array.from({ length: 30 }, (_, i) => ({
      time: time - (29 - i) * 5000,
      elapsedMs: 5000,
      values:
        i === 28
          ? {}
          : {
              tvoice: {
                count: i === 29 ? 600 : 1,
                p50: i * 10,
                p95: i * 10,
                max: i * 10,
                approximate: i === 29,
              },
            },
      calls: 1,
      flowCalls: 1,
      rxBytes: 1024,
      txBytes: 2048,
      peakBytes: 8192,
      pendingBytes: 128,
      droppedFrames: 2,
      interruptions: 1,
      failures: 0,
    })),
  }
}

test('性能趋势按单周期读数，键盘缩放与空样本可辨，按同期事件查看原轮次', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const { id } = await (await page.request.post(api + '/sessions', { data: { agentId: 'mia' } })).json()
  const text = '查订单 SC20260519'
  expect(
    (await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })).ok(),
  ).toBeTruthy()
  const mock = report(Date.now())
  await page.route('**' + api + '/performance', (route) => route.fulfill({ json: mock }))
  await page.goto(prefix + '/studio#trace?tab=system')
  const panel = page.getByRole('region', { name: '实时性能' })
  const graph = panel.getByRole('slider')
  const metric = panel.getByLabel('性能曲线指标')
  await expect(panel).toContainText('仅本地采样')
  await expect(graph).toHaveAttribute('aria-valuemax', '30')
  await expect(graph).toHaveAttribute('aria-valuetext', /≈ 290 ms/)
  await expect(panel.locator('.pf-reading')).toContainText('n = 600')
  await expect(metric.locator('option[value="cpuPct"]')).toHaveCount(0)
  await graph.press('ArrowLeft')
  await expect(graph).toHaveAttribute('aria-valuetext', /—/)
  await graph.press('Home')
  await expect(graph).toHaveAttribute('aria-valuetext', /· 0 ms/)
  await panel.getByRole('button', { name: '1 min' }).click()
  await expect(graph).toHaveAttribute('aria-valuemax', '12')
  await metric.selectOption('tts')
  await expect(panel).toContainText('当前时段无该指标样本')
  await panel.locator('summary').click()
  await panel.getByRole('button', { name: /单段积压峰值/ }).click()
  await expect(graph).toHaveAttribute('aria-valuetext', /8 KiB/)
  await panel.getByRole('button', { name: '同期轮次' }).click()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /查订单/ })
    .click()
  await expect(page.locator('.tm-copy')).toContainText(text)
  await page.goBack()
  await expect(metric).toHaveValue('peakBytes')
  await expect(graph).toHaveAttribute('aria-valuemax', '12')
})

test('性能趋势窄屏英文无溢出，失败可恢复，未采样时不显示曲线', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  let status = 'empty'
  const mock = report(Date.now())
  mock.exporter = 'error'
  for (const s of mock.samples) s.process = { cpuPct: 103, rssBytes: 52428800, heapBytes: 2048, loopMs: 2 }
  await page.route('**' + prefix + '/api/performance', (route) =>
    route.fulfill(
      status === 'error'
        ? { status: 503, json: {} }
        : { json: status === 'empty' ? { ...mock, samples: [] } : mock },
    ),
  )
  await page.goto(prefix + '/studio#trace?tab=system')
  const panel = page.locator('.pf-panel')
  await expect(panel).toContainText('等待首个采样周期结束')
  await expect(panel.getByRole('slider')).toHaveCount(0)
  status = 'error'
  await page.reload()
  await expect(panel.getByRole('alert')).toContainText('性能采样读取失败')
  status = 'ok'
  await panel.getByRole('button', { name: '重试' }).click()
  await expect(panel).toContainText('OTel 导出异常')
  mock.exporter = 'overloaded'
  mock.traceLoss = { stages: 1360, roots: 3, failed: 8 }
  await page.reload()
  await expect(panel).toContainText('OTel 队列过载')
  await expect(panel).toContainText('排队丢弃阶段跨度 1,360')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 700 })
  await expect(panel).toContainText('Root spans dropped 3')
  await expect(panel).toContainText('Spans in failed exports 8')
  await panel.getByLabel('Performance metric').selectOption('cpuPct')
  await expect(panel.getByRole('slider')).toHaveAttribute('aria-valuetext', /103%/)
  await panel.locator('summary').click()
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('实时性能只在新采样时反馈，键盘锁定不会跟随刷新，Esc 恢复跟随', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const data = report(Date.now() - 10000)
  data.intervalMs = 60000
  await page.route('**' + prefix + '/api/performance', (route) => route.fulfill({ json: data }))
  await page.addInitScript(() => {
    const animate = Element.prototype.animate
    Element.prototype.animate = function (frames, opts) {
      const animation = animate.call(this, frames, opts)
      if (animation.id === 'live-signal' && this.matches('.pf-reading strong')) {
        this.setAttribute('data-pulses', String(1 + Number(this.getAttribute('data-pulses'))))
      }
      return animation
    }
  })
  await page.goto(prefix + '/studio#trace?tab=system')
  const reading = page.locator('.pf-reading strong')
  const graph = page.locator('.pf-graph').getByRole('slider')
  await expect(reading).toHaveText('≈ 290 ms')
  const pulses = () => reading.evaluate((node) => Number(node.getAttribute('data-pulses')))
  expect(await pulses()).toBe(0)
  async function update(ms: number) {
    const latest = data.samples.at(-1)!
    data.samples.push({
      ...latest,
      time: latest.time + 5000,
      values: { tvoice: { count: 1, p50: ms, p95: ms, max: ms, approximate: false } },
    })
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await expect(graph).toHaveAttribute('aria-valuemax', String(data.samples.length))
  }
  await update(342)
  await expect(reading).toHaveText('342 ms')
  expect(await pulses()).toBe(1)
  await graph.press('Home')
  await expect(graph).toHaveAttribute('data-pinned', 'true')
  await update(171)
  await expect(reading).toHaveText('0 ms')
  await expect(graph).toBeFocused()
  expect(await pulses()).toBe(1)
  await graph.press('Escape')
  await expect(reading).toHaveText('171 ms')
  const bounds = await graph.boundingBox()
  await page.mouse.click(bounds!.x + bounds!.width * 0.8, bounds!.y + 3)
  await expect(graph).toHaveAttribute('aria-valuenow', '26')
  await page.getByRole('button', { name: '回到最新' }).click()
  await expect(reading).toHaveText('171 ms')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await update(122)
  await expect(reading).toHaveText('122 ms')
  expect(await pulses()).toBe(1)
})
