import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const logistics = '物流到哪了 SC20260519'
  for (const text of [
    '查订单 SC20260519',
    '查询订单 SC20260518',
    '发票怎么开',
    logistics,
    '取消订单 SC20260519',
  ]) {
    const created = await page.request.post(api + '/sessions', { data: { agentId: 'mia', channel: 'chat' } })
    expect(created.status()).toBe(201)
    const { id } = await created.json()
    const reply = await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })
    expect(reply.ok()).toBeTruthy()
  }
  const state: State = await (await page.request.get(api + '/state')).json()
  // A direct dispatch and reused prefetch refer to the same real order lookup.
  expect(state.tasks.filter((job) => job.capabilityId === 'order.query' && job.attempts === 1)).toHaveLength(
    2,
  )
  expect(state.tasks.find((job) => job.capabilityId === 'order.cancel')).toMatchObject({
    attempts: 0,
    status: 'waiting_approval',
  })
  const source = state.sessions
    .flatMap((s) => s.messages)
    .find((m) => m.role === 'user' && m.text === logistics)!
  await page.goto(prefix + '/studio#insights')
  await page.locator('.page-head').getByRole('button', { name: '问题与调用排行' }).click()
  await expect(page).toHaveURL(/#insights\?tab=frequency$/)
  const view = page.locator('.page.fq')
  const tab = (name: string) => view.locator('.fq-tabs').getByRole('button', { name, exact: true })
  const rows = view.locator('.fq-row')
  const detail = view.locator('.fq-detail')
  return { source, view, tab, rows, detail }
}

test('问题排行合并不同订单号，工具按真实调用排序，反查问法并返回原轮', async ({ page }) => {
  const { source, view, tab, rows, detail } = await setup(page)
  await expect(rows).toHaveCount(4)
  await expect(rows.first()).toContainText('查询订单')
  await expect(rows.first().locator('b')).toHaveText('2')
  await expect(view).not.toContainText(/SC2026051[89]/)
  await expect(rows.filter({ hasText: '发票' })).toHaveCount(1)
  await expect(detail.locator('.fq-sample')).toHaveCount(2)
  await detail.locator('.fq-relation[data-kind="tool"]').filter({ hasText: '订单查询' }).click()
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toContainText('订单查询')
  await expect(rows.first().locator('b')).toHaveText('2')
  await expect(rows.last()).toContainText('物流查询')
  await expect(detail.locator('.fq-relation').filter({ hasText: '查询订单' })).toHaveCount(1)
  await rows.last().click()
  await expect(detail.locator('.fq-relation[data-kind=question]')).toContainText('物流')
  await expect(detail.locator('.fq-sample')).toHaveCount(1)
  await detail.locator('.fq-sample').click()
  await expect(page).toHaveURL(new RegExp('#quality/' + source.id + '[?]tab=metrics$'))
  await expect(page.getByRole('dialog').locator('.tm-copy')).toHaveText(source.text)
  await page.goBack()
  await expect(rows.last()).toHaveAttribute('aria-pressed', 'true')
  await expect(detail.locator('.fq-sample')).toHaveCount(1)
  await detail.locator('.fq-relation[data-kind="question"]').filter({ hasText: '物流' }).click()
  await expect(rows).toHaveCount(4)
  await expect(rows.filter({ hasText: '物流' })).toHaveAttribute('aria-pressed', 'true')
  await tab('模型').click()
  await expect(view).toContainText('不含落选候选、独立转写复核和 TTS')
  await tab('预取').click()
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toContainText('订单查询')
  await expect(rows.first().locator('b')).toHaveText('2')
})

test('排行支持直接选择维度，英文窄屏能看到关联与原轮', async ({ page }) => {
  const { view, tab, rows, detail } = await setup(page)
  await tab('工具调用').click()
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toContainText('订单查询')
  await page.setViewportSize({ width: 390, height: 940 })
  await rows.first().click()
  await expect(detail.locator('.fq-sample')).toHaveCount(2)
  await expect(detail.locator('.fq-relation[data-kind=question]')).toBeInViewport()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 360, height: 740 })
  await expect(view.locator('.fq-tabs [aria-pressed=true]')).toHaveText(/Tool (calls|use)/)
  await expect(detail.locator('.fq-sample').first()).toBeVisible()
  expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await detail.locator('.fq-relation[data-kind="question"]').filter({ hasText: '查询订单' }).click()
  await expect(rows.first()).toContainText('查询订单')
  await expect(detail.locator('.fq-sample')).toHaveCount(2)
  expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('只看未匹配和跨渠道筛选会同步清除旧排行、原轮与统计', async ({ page }) => {
  const { view, rows, detail } = await setup(page)
  const counts = view.locator('.fq-kpi dd')
  const unmatched = view.getByRole('checkbox', { name: '仅未匹配' })
  await expect(counts).toHaveText(['5', '5', '3', '1'])
  await unmatched.check()
  await expect(counts).toHaveText(['1', '1', '0', '1'])
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('发票')
  await expect(detail).toContainText('本组没有工具执行记录')
  await expect(detail.locator('.fq-sample')).toHaveCount(1)
  await view.getByLabel('渠道筛选').selectOption('sim')
  await expect(view.locator('.fq-empty')).toContainText('当前范围暂无记录')
  await expect(counts).toHaveText(['0', '0', '0', '0'])
  await expect(detail).not.toBeVisible()
  await view.getByRole('button', { name: '清除筛选' }).click()
  await expect(unmatched).not.toBeChecked()
  await expect(rows).toHaveCount(4)
  await expect(counts).toHaveText(['5', '5', '3', '1'])
  for (const term of ['发票', '开票', '发票怎么开', '如何开票']) {
    await view.getByLabel('搜索当前排行').fill(term)
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText('如何开发票')
    await expect(detail.locator('.fq-sample')).toHaveCount(1)
  }
  await view.getByLabel('搜索当前排行').fill('物流')
  await expect(rows).toHaveCount(1)
  await expect(detail.locator('.fq-relation[data-kind=tool]')).toContainText('物流查询')
})

test('锁定工具后只统计关联轮次，原轮下钻和返回保留范围，取消后恢复全部问法', async ({ page }) => {
  const { view, tab, rows, detail } = await setup(page)
  await tab('工具调用').click()
  await detail.getByRole('button', { name: '查看全部相关问题' }).click()
  await expect(view.locator('.fq-scope')).toContainText('订单查询')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('查询订单')
  await expect(view.locator('.fq-kpi dd')).toHaveText(['2', '2', '2', '0'])
  await detail.locator('.fq-sample').first().click()
  await expect(page).toHaveURL(/#quality\/[^?]+[?]tab=metrics$/)
  await page.goBack()
  await expect(view.locator('.fq-scope')).toContainText('订单查询')
  await expect(rows).toHaveCount(1)
  await view.getByRole('button', { name: '取消限定' }).click()
  await expect(rows).toHaveCount(4)
  await detail.getByRole('button', { name: '查看全部关联工具' }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('订单查询')
})
