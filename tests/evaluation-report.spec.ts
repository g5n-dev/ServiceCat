import { readFile } from 'node:fs/promises'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { State } from '../shared'
import type { SandboxEvaluation } from '../sandbox'
import { newWorkspace } from './commitFixture'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const path = '**/api/evaluations/run'
async function fixture(page: Page, more = 0) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  for (let i = 1; i <= more; i++) {
    const data = {
      id: 'report-' + i,
      agentId: 'mia',
      text: '第' + i + '项 你喜欢什么颜色',
      expected: i % 5 ? 'unknown' : 'order.query',
    }
    expect((await page.request.post(api + '/evaluations', { data })).ok()).toBeTruthy()
  }
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const before = await state()
  const modal = page.getByRole('dialog')
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(prefix + '/studio#evaluations')
  return { modal, state, before, errors, api }
}

async function download(page: Page, control: Locator, kind: string) {
  const event = page.waitForEvent('download')
  await control.press('Enter')
  const file = await event
  expect(file.suggestedFilename()).toMatch(new RegExp('^servicecat-' + kind + '-[0-9]+[.]json$'))
  const body = await readFile(await file.path(), 'utf8')
  await file.delete()
  return JSON.parse(body)
}

test('真实 gzip 评测恢复原始 UTF-8，窄屏英文下载保留分页与筛选外的整份报告', async ({ page }) => {
  const { modal, before, state, errors } = await fixture(page, 25)
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English' }).check()
  await button(page, 'Done').click()
  await page.setViewportSize({ width: 320, height: 720 })
  await button(page, 'Sandbox evaluation').click()
  const mock = '带有中文与多字节字符𠮷'.repeat(320)
  await modal.getByLabel('Mock model response').fill(mock)
  const pending = page.waitForResponse(path)
  await button(modal, 'Run sandbox evaluation').click()
  const response = await pending
  expect(response.request().headers()['x-servicecat-report-encoding']).toBe('gzip')
  const headers = response.headers()
  expect(headers['content-encoding']).toBe('gzip')
  const raw = await response.body()
  expect(Number(headers['content-length'])).toBeLessThan(raw.length)
  expect(Number(headers['x-servicecat-report-bytes'])).toBe(raw.length)
  const all: SandboxEvaluation[] = JSON.parse(raw.toString())
  expect(all).toHaveLength(before.evaluations.length)
  await modal.getByLabel('Failed cases only').check()
  await modal.getByLabel('Filter sandbox results').fill('report-25')
  await expect(modal.getByRole('article')).toHaveCount(1)
  await button(modal, 'Show mock result').click()
  await expect(modal.locator('article pre')).toHaveText(mock)
  expect(await modal.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  expect(await download(page, button(modal, 'Download full report'), 'sandbox')).toEqual(all)
  await expect(modal.getByLabel('Filter sandbox results')).toHaveValue('report-25')
  expect((await state()).evaluations).toEqual(before.evaluations)
  expect(errors).toEqual([])
})

test('截断、替换、重复、步骤损坏或长度不符的报告不可展示下载，草稿保留可重试', async ({ page }) => {
  const { modal, before, state, errors } = await fixture(page)
  await button(page, '沙盒评估').click()
  const text = modal.getByLabel('模拟模型回复')
  await text.fill('保留这份草稿')
  const run = button(modal, '运行沙盒评估')
  for (const issue of [
    'partial',
    'wrong-input',
    'duplicate',
    'step',
    'length',
    'invalid-json',
    'invalid-utf8',
  ]) {
    await page.route(
      path,
      async (route) => {
        const response = await route.fetch()
        const rows: SandboxEvaluation[] = await response.json()
        if (issue === 'partial') rows.pop()
        if (issue === 'wrong-input') rows[0].text = '另一份原话'
        if (issue === 'duplicate') rows[1] = rows[0]
        if (issue === 'step') Object.assign(rows[0], { steps: null })
        const body = Buffer.from(JSON.stringify(rows) + (issue === 'invalid-json' ? '[' : ''))
        if (issue === 'invalid-utf8') body[body.findIndex((byte) => byte > 127)] = 255
        const headers = response.headers()
        headers['content-length'] = String(body.length)
        headers['x-servicecat-report-bytes'] = String(body.length + Number(issue === 'length'))
        await route.fulfill({ status: 200, headers, body })
      },
      { times: 1 },
    )
    const response = page.waitForResponse(path)
    await run.click()
    await response
    await expect(modal.getByRole('alert'), issue).toContainText('评测报告不完整')
    await expect(modal.getByRole('article')).toHaveCount(0)
    await expect(button(modal, '下载完整报告')).toHaveCount(0)
    await expect(text).toHaveValue('保留这份草稿')
  }
  await run.press('Enter')
  await expect(modal.getByRole('article')).toHaveCount(before.evaluations.length)
  await expect(modal.getByRole('alert')).toHaveCount(0)
  expect((await state()).evaluations).toEqual(before.evaluations)
  expect(errors).toEqual([])
})

// Feed a genuine response back to the app one chunk at a time. Pause in the
// middle of a Chinese character so a naive per-chunk UTF-8 decode would fail.
async function pauseBody(page: Page) {
  await page.evaluate(() => {
    const fetch = window.fetch
    window.fetch = async (input, options) => {
      if (!String(input).endsWith('/evaluations/run')) return fetch(input, options)
      window.fetch = fetch
      const response = await fetch(input, options)
      const bytes = new Uint8Array(await response.arrayBuffer())
      const split = bytes.findIndex((b) => b >= 0xe0) + 1
      const abort = new AbortController()
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.slice(0, split))
            window.addEventListener(
              'release-report',
              () => {
                controller.enqueue(bytes.slice(split))
                controller.close()
              },
              { once: true, signal: abort.signal },
            )
          },
          cancel() {
            abort.abort()
            document.body.dataset.cancelled = 'yes'
          },
        }),
        { headers: response.headers },
      )
    }
  })
}

test('接收中的沙盒报告可停止，不显示部分数据，重试支持跨分块汉字并限制解压后体积', async ({ page }) => {
  const { modal, before, errors } = await fixture(page)
  await button(page, '沙盒评估').click()
  const run = button(modal, '运行沙盒评估')
  await pauseBody(page)
  await run.click()
  await expect(modal.getByRole('status')).toContainText('接收评测报告')
  await expect(modal.getByRole('article')).toHaveCount(0)
  await button(modal, '停止').click()
  await expect(page.locator('body')).toHaveAttribute('data-cancelled', 'yes')
  await expect(modal.getByRole('status')).toContainText('已停止')
  await page.evaluate(() => {
    const fetch = window.fetch
    window.fetch = async (input, options) => {
      if (!String(input).endsWith('/evaluations/run')) return fetch(input, options)
      window.fetch = fetch
      return new Response(new Uint8Array(8 * 1024 * 1024 + 1), { headers: { 'Content-Encoding': 'gzip' } })
    }
  })
  await run.click()
  await expect(modal.getByRole('alert')).toContainText('8 MiB')
  await pauseBody(page)
  await run.click()
  await expect(modal.getByRole('status')).toContainText('接收评测报告')
  await page.evaluate(() => window.dispatchEvent(new Event('release-report')))
  await expect(modal.getByRole('article')).toHaveCount(before.evaluations.length)
  await expect(modal.getByRole('article').first()).toContainText(before.evaluations[0].text)
  expect(errors).toEqual([])
})

test('正式提交后回执残缺时先核对已存结果，不自动重跑，完整重跑可下载全量', async ({ page }) => {
  const { before, state, errors } = await fixture(page, 20)
  let submitted = 0
  page.on('request', (req) => {
    if (req.url().endsWith('/evaluations/run')) submitted++
  })
  await page.route(
    path,
    async (route) => {
      const response = await route.fetch()
      const rows = await response.json()
      const body = JSON.stringify(rows.slice(0, 1))
      const headers = response.headers()
      headers['content-length'] = headers['x-servicecat-report-bytes'] = String(Buffer.byteLength(body))
      await route.fulfill({ status: 200, headers, body })
    },
    { times: 1 },
  )
  const run = button(page, '运行全部测试')
  await run.click()
  await expect(page.locator('.op-tests').getByRole('alert')).toContainText('结果可能已保存')
  await expect(button(page, '下载完整报告')).toHaveCount(0)
  expect((await state()).evaluations.every((row) => row.at)).toBeTruthy()
  expect(submitted).toBe(1)
  const pending = page.waitForResponse(path)
  await run.click()
  const rows = await (await pending).json()
  await expect(page).toHaveURL(/tab=fail/)
  await expect(page.locator('.op-tests').getByRole('alert')).toHaveCount(0)
  await page.getByLabel('搜索语句或意图').fill('report-20')
  await expect(page.locator('.op-example:not(.op-labels)')).toHaveCount(1)
  expect(await download(page, button(page, '下载完整报告'), 'formal')).toEqual(rows)
  expect(rows).toHaveLength(before.evaluations.length)
  expect(submitted).toBe(2)
  expect((await state()).tasks).toEqual(before.tasks)
  expect(errors).toEqual([])
})
