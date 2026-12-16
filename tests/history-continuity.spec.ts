import { test, expect, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { Session } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
// Let the real local service commit and send SSE. Hold just the HTTP receipt
// until the user has had time to switch pages or initiate another operation.
async function delayReceipt(page: Page, path: string) {
  let resume!: () => void
  let accepted!: () => void
  const hold = new Promise<void>((resolve) => (resume = resolve))
  const ready = new Promise<void>((resolve) => (accepted = resolve))
  await page.route(
    '**' + path,
    async (route) => {
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      accepted()
      await hold
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  return {
    ready,
    resume,
    async complete() {
      const acknowledged = page.waitForResponse(
        (r) => r.url().endsWith(path) && r.request().method() === 'POST',
      )
      resume()
      await (await acknowledged).finished()
      await page.evaluate(
        () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
      )
    },
  }
}

test('智能体保存回执晚于浏览器后退时保留知识库页面与输入', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#knowledge')
  await expect(page.getByLabel('搜索知识')).toBeVisible()
  await page.evaluate(() => (location.hash = 'agents/mia'))
  await page.getByLabel('名称', { exact: true }).fill('延迟确认的名称')
  const gate = await delayReceipt(page, prefix + '/api/agents')
  try {
    await button(page, '保存智能体').click()
    await gate.ready
    await page.goBack()
    await expect(page).toHaveURL(/#knowledge$/)
    await page.getByLabel('搜索知识').fill('尚未提交的查找')
    await gate.complete()
    await expect(page).toHaveURL(/#knowledge$/)
    await expect(page.getByLabel('搜索知识')).toHaveValue('尚未提交的查找')
  } finally {
    gate.resume()
  }
})

test('关闭已提交的意图后，同页新建草稿不受旧回执影响', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#intents')
  await page.locator('.st-rule').first().click()
  const name = page.getByRole('dialog').getByLabel('意图名称')
  await name.fill('已保存的第一个意图')
  const gate = await delayReceipt(page, prefix + '/api/rules')
  try {
    await button(page, '保存意图').click()
    await gate.ready
    await page.keyboard.press('Escape')
    await button(page, '新建意图').click()
    await name.fill('第二个意图尚未保存')
    await gate.complete()
    await expect(name).toHaveValue('第二个意图尚未保存')
    await page.keyboard.press('Escape')
    await expect(page.locator('.st-rule').first()).toContainText('已保存的第一个意图')
  } finally {
    gate.resume()
  }
})

test('访客新咨询、后退和前进仅恢复本人的草稿、附件与阅读位置', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.setViewportSize({ width: 360, height: 600 })
  await page.goto(prefix + '/chat')
  await button(page, '以访客身份咨询').click()
  await button(page, '转人工').click()
  await expect(button(page, '已转人工')).toBeVisible()
  const input = page.getByRole('textbox', { name: '输入消息' })
  const stream = page.locator('.portal-stream')
  await input.fill('甲的咨询 ' + '这是前面的对话。'.repeat(140))
  await button(page, '发送').click()
  await expect(input).toHaveValue('')
  await input.fill('只给甲的草稿')
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: '甲的附件.txt', mimeType: 'text/plain', buffer: Buffer.from('仅甲') })
  await expect(page.locator('.af-drafts')).toContainText('甲的附件.txt')
  await stream.evaluate((el) => (el.scrollTop = 95))
  await expect.poll(() => stream.evaluate((el) => el.scrollTop)).toBe(95)
  await button(page, '新咨询').click()
  await expect(input).toHaveValue('')
  await input.fill('给乙的首条')
  const gate = await delayReceipt(page, prefix + '/api/client/sessions')
  try {
    await button(page, '发送').click()
    await gate.ready
    await page.goBack()
    await expect(input).toHaveValue('只给甲的草稿')
    await expect(page.locator('.af-drafts')).toContainText('甲的附件.txt')
    await expect.poll(() => stream.evaluate((el) => el.scrollTop)).toBe(95)
    await gate.complete()
    const sessions = async (): Promise<Session[]> =>
      (await (await page.request.get(prefix + '/api/client/state')).json()).sessions
    await expect
      .poll(
        async () => (await sessions()).filter((s) => s.messages.some((m) => m.text === '给乙的首条')).length,
      )
      .toBe(1)
    await expect(input).toHaveValue('只给甲的草稿')
    await expect(page.locator('.portal-turn.user')).toHaveCount(1)
    await page.goForward()
    await expect(page.locator('.portal-turn.user p')).toHaveText('给乙的首条')
    await expect(input).toHaveValue('')
    await expect(page.locator('.af-drafts')).toHaveCount(0)
    await input.fill('只给乙的草稿')
    await button(page, '咨询记录').click()
    await page
      .getByRole('dialog')
      .getByText(/甲的咨询/)
      .click()
    await expect(input).toHaveValue('只给甲的草稿')
    await expect.poll(() => stream.evaluate((el) => el.scrollTop)).toBe(95)
    await page.goBack()
    await expect(input).toHaveValue('只给乙的草稿')
    const serialized = await page.evaluate(() =>
      JSON.stringify([history.state, location.href, localStorage, sessionStorage]),
    )
    expect(serialized).not.toMatch(/只给|咨询|甲的附件|给乙的首条/)
    for (const s of await sessions()) expect(serialized).not.toContain(s.id)
    await button(page, '退出').click()
    await button(page, '以访客身份咨询').click()
    await expect(input).toHaveValue('')
    await page.goBack()
    await expect(input).toHaveValue('')
    await expect(page.locator('.portal-turn')).toHaveCount(0)
    await expect(page.locator('.af-drafts')).toHaveCount(0)
  } finally {
    gate.resume()
  }
})
