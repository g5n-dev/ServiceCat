import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function play(page: Page, selector: string, endpoint: string) {
  // Observe real native playback of the response blob, including decode errors.
  await page.evaluate(() => {
    const original = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      this.addEventListener(
        'ended',
        () => {
          document.documentElement.dataset.played = String(this.currentTime)
        },
        { once: true },
      )
      return original.call(this)
    }
  })
  const response = page.waitForResponse((r) => r.url().endsWith(endpoint) && r.request().method() === 'POST')
  await page
    .locator(selector)
    .last()
    .getByTitle('朗读')
    .or(page.locator(selector).last().getByLabel('朗读'))
    .click()
  const audio = await response
  expect(audio.ok()).toBeTruthy()
  expect(audio.headers()['content-type']).toMatch(/^audio\//)
  expect((await audio.body()).length).toBeGreaterThan(44)
  await expect
    .poll(() => page.evaluate(() => Number(document.documentElement.dataset.played || 0)), {
      timeout: 25000,
    })
    .toBeGreaterThan(0)
}

test('工作台用本机语音合成和转写查单，员工及访客都能播完服务端合成的答复', async ({ page, context }) => {
  test.skip(process.env.SERVICECAT_TEST_VOICE !== '1', '需要本机 Rust、Whisper 和系统音色')
  test.setTimeout(120000)
  const slug = 'voice-' + randomUUID().slice(0, 8)
  const root = '/t/' + slug
  const password = randomUUID()
  expect(
    (await page.request.post('/api/tenants', { data: { slug, name: '语音播放验收', password } })).status(),
  ).toBe(201)
  expect(
    (await page.request.post(root + '/api/auth/login', { data: { name: 'admin', password } })).ok(),
  ).toBeTruthy()
  for (const [tab, label] of [
    ['asr', '语音识别'],
    ['tts', '语音合成'],
  ]) {
    await page.goto(root + '/studio#models?tab=' + tab)
    await button(page, '添加模型').click()
    const form = page.getByRole('dialog')
    await form
      .getByLabel('服务地址')
      .fill('http://127.0.0.1:' + (process.env.SERVICECAT_VOICE_PORT || 4321) + '/v1')
    await form.getByLabel('设为默认' + label).check()
    await button(page, '保存模型').click()
    await expect(form).toHaveCount(0)
    await expect(page.getByText('本机 Rust 语音 ' + label, { exact: true }).first()).toBeVisible()
  }
  await page.goto(root + '/studio#voice')
  await button(page, '关闭自动朗读').click()
  await button(page, '测试语音链路').click()
  await expect(page.locator('.caption.user').last()).toContainText(/昨天.*订单/, { timeout: 45000 })
  await expect(page.locator('.caption.assistant').last()).toContainText('SC20260518')
  await play(page, '.caption.assistant', '/api/models/speech')
  const guest = await context.newPage()
  await guest.goto(root + '/chat')
  await button(guest, '以访客身份咨询').click()
  await guest.getByLabel('输入消息').fill('查询订单 SC20260518')
  await button(guest, '发送').click()
  const reply = guest.locator('.portal-turn.assistant').last()
  await expect(reply).toContainText('SC20260518')
  await play(guest, '.portal-turn.assistant', '/api/client/models/speech')
  await guest.reload()
  await expect(reply).toContainText('SC20260518')
})
