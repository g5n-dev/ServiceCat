import { test, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const first = 'SC20260518'
const second = 'SC20260519'
const repeat = '再说一遍'
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })

async function fixture(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio#'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const post = async (path: string, data: object) => {
    const res = await page.request.post(api + path, { data })
    expect(res.ok(), path).toBeTruthy()
    return res.json()
  }
  const make = async (order: string) => {
    const { id } = await post('/sessions', { channel: 'chat', agentId: 'mia' })
    const lines = [
      '申请退款 ' + order,
      '查物流 ' + (order === first ? second : first),
      '退款 ' + order + ' 处理了吗？',
      repeat,
    ]
    for (const text of lines) await post('/sessions/' + id + '/messages', { text })
    const s = (await state()).sessions.find((s) => s.id === id)!
    const anchor = s.messages.findLast((m) => m.role === 'user')!
    const { ids } = await post('/evaluations/collect', {
      agentId: 'mia',
      source: { kind: 'turn', sessionId: id },
      rows: [{ id: anchor.id, text: repeat, expected: 'order.query' }],
    })
    return { id, anchor, lines, caseId: ids[0], url: studio + 'quality/' + anchor.id + '?tab=metrics' }
  }
  const a = await make(first)
  const b = await make(second)
  expect(a.caseId).not.toEqual(b.caseId)
  return { studio, state, post, a, b }
}

test('两条同文重述回放能精确核对来源，打开质检不丢批量报告', async ({ page }, info) => {
  const { studio, state, a, b, post } = await fixture(page)
  for (let i = 0; i < 20; i++)
    await post('/evaluations', {
      id: 'extra-' + i,
      agentId: 'mia',
      text: '占位样本' + i,
      expected: 'unknown',
    })
  const before = await state()
  await page.goto(studio + 'evaluations?tab=sandbox')
  await button(page, '运行沙盒评估').click()
  const results = page.getByRole('dialog', { name: '沙盒评估' })
  const rows = results.getByRole('article', { name: repeat, exact: true })
  const search = results.getByLabel('筛选沙盒结果')
  await search.fill(a.anchor.id)
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText(a.id)
  await search.fill(b.id)
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText(b.id)
  await search.fill(repeat)
  await expect(rows).toHaveCount(2)
  await rows.last().scrollIntoViewIfNeeded()
  await page.screenshot({ animations: 'disabled', path: info.outputPath('batch.png') })
  await page.setViewportSize({ width: 320, height: 740 })
  for (const src of [a, b]) {
    const row = rows.filter({ hasText: src.id })
    await expect(row).toHaveCount(1)
    await expect(row).toContainText('带入前文 3 轮')
    await row.locator('summary').press('Enter')
    await expect(row.locator('li')).toHaveText(src.lines)
    await expect(row).not.toContainText('需人工审批')
    await fits(results)
    await row
      .locator('.ev-origin')
      .evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await page.screenshot({
      animations: 'disabled',
      path: info.outputPath('batch-' + (src === a ? 'first' : 'second') + '.png'),
    })
    const link = row.getByRole('link', { name: '在新标签页查看质检轮次' })
    const opened = page.context().waitForEvent('page')
    await link.press('Enter')
    const qa = await opened
    await expect(qa).toHaveURL(src.url)
    await expect(qa.locator('.td-messages')).toContainText(repeat)
    await qa.locator('.td-dialogue [data-anchor="source"]').click()
    await expect(qa).toHaveURL(studio + 'sessions/' + src.id + '?message=' + src.anchor.id)
    await qa.close()
    await expect(row.locator('details.ev-origin')).toHaveAttribute('open', '')
    await expect(search).toHaveValue(repeat)
  }
  const after = await state()
  expect(after.tasks).toEqual(before.tasks)
  expect(after.evaluations).toEqual(before.evaluations)
})

async function fits(loc: Locator) {
  expect(await loc.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
}

test('正式用例指向原轮，编辑后清除前文并独立试跑', async ({ page }, info) => {
  const { studio, a } = await fixture(page)
  await page.goto(studio + 'evaluations')
  const search = page.getByPlaceholder('搜索语句或意图')
  await search.fill(a.id)
  const row = page.locator('.op-tests .op-example:not(.op-labels)')
  await expect(row).toHaveCount(1)
  await row.locator('button.op-stack').click()
  const form = page.getByRole('dialog', { name: '编辑测试用例' })
  await form.locator('.ev-origin summary').click()
  await expect(form.locator('.ev-origin li')).toHaveText(a.lines)
  await button(form, '试跑').click()
  await expect(form.locator('.op-trial')).toContainText('带入前文 3 轮')
  await form.getByLabel('用户输入').fill('查物流 SC20260519')
  await expect(form.locator('.op-trial')).toHaveCount(0)
  await expect(form.locator('.ev-origin')).toContainText('不带入前文')
  await expect(form.locator('.ev-origin a')).toHaveCount(0)
  await button(form, '试跑').click()
  await expect(form.locator('.op-trial')).toContainText('独立单轮验证')
  await page.keyboard.press('Escape')
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await page.setViewportSize({ width: 320, height: 740 })
  await row.locator('summary').click()
  await expect(row).toContainText('View current source')
  await expect(row.locator('.ev-origin li')).toHaveText(a.lines)
  await fits(row)
  await row
    .locator('.ev-origin')
    .evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await page.screenshot({ animations: 'disabled', path: info.outputPath('formal-en.png') })
})

test('同轮数前文被更正后，旧报告只提示刷新，不借用其他来源', async ({ page }) => {
  const { studio, a, b, state } = await fixture(page)
  const before = await state()
  // Simulate a newer browser snapshot without rewriting any stored message.
  await page.addInitScript((id: string) => {
    const Original = window.EventSource
    window.EventSource = class extends Original {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener(
          'snapshot',
          (event) => {
            const next = JSON.parse(event.data) as State
            const session = next.sessions.find((s) => s.id === id)!
            session.messages.find((m) => m.role === 'user')!.text = '另一个客户请求'
            window.addEventListener(
              'replace-prefix',
              () => this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(next) })),
              { once: true },
            )
          },
          { once: true },
        )
      }
    }
  }, a.id)
  await page.goto(studio + 'evaluations?tab=sandbox')
  await button(page, '运行沙盒评估').click()
  const rows = page
    .getByRole('dialog', { name: '沙盒评估' })
    .getByRole('article', { name: repeat, exact: true })
  const original = rows.filter({ hasText: a.id })
  await original.locator('summary').click()
  await expect(original.locator('li')).toHaveText(a.lines)
  await page.evaluate(() => window.dispatchEvent(new Event('replace-prefix')))
  const changed = rows.filter({ hasText: '来源前文已变化，请重新评估。' })
  await expect(changed).toHaveCount(1)
  await expect(changed.locator('a,li,summary')).toHaveCount(0)
  await expect(changed).not.toContainText('另一个客户请求')
  await expect(rows.filter({ hasText: b.id }).locator('summary')).toBeVisible()
  expect((await state()).sessions).toEqual(before.sessions)
})
