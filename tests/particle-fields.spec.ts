import { test, expect, type Page } from '@playwright/test'
import type { State } from '../shared'

async function browserSpeechFixture(page: Page) {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext()
      return context.createMediaStreamDestination().stream
    }
    Object.defineProperty(window, 'SpeechRecognition', {
      value: class {
        onresult!: (result: unknown) => void
        receive = (event: Event) => {
          const { transcript, isFinal } = (event as CustomEvent).detail
          this.onresult({ resultIndex: 0, results: [{ 0: { transcript }, isFinal }] })
        }
        start() {
          window.addEventListener('transcript', this.receive)
        }
        abort() {
          window.removeEventListener('transcript', this.receive)
        }
      },
    })
    const history: string[] = []
    const record = (action: string) => history.push(action)
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        speak() {
          record('speak')
        },
        pause() {
          record('pause')
        },
        resume() {
          record('resume')
        },
        cancel() {
          record('cancel')
        },
      },
    })
  })
}

const prefsButton = (page: Page) => page.getByRole('button', { name: /^(外观与语言|Appearance & language)$/ })

test('声场可在 线条/粒子 间切换，HTML 数据集与画布 data-style 同步，无 pageerror', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto('/studio#voice')
  await prefsButton(page).click()
  await page.getByRole('radio', { name: '粒子', exact: true }).check()
  await expect(page.locator('html')).toHaveAttribute('data-sound-style', 'particles')
  await expect(page.locator('canvas.sound-field')).toHaveAttribute('data-style', 'particles')
  await page.getByRole('radio', { name: '线条', exact: true }).check()
  await expect(page.locator('html')).toHaveAttribute('data-sound-style', 'lines')
  await expect(page.locator('canvas.sound-field')).toHaveAttribute('data-style', 'lines')
  expect(errors).toEqual([])
})

test('真实意图事件驱动流星：粒子模式挂载引擎画布，过期后解绑无残留', async ({ page, request }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const state = async (): Promise<State> => (await request.get('/api/state')).json()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const transcript = (text: string) =>
    page.evaluate(
      (detail) => window.dispatchEvent(new CustomEvent('transcript', { detail })),
      { transcript: text, isFinal: true },
    )
  let sessionId = ''
  try {
    await browserSpeechFixture(page)
    await page.goto('/studio#voice')
    await prefsButton(page).click()
    await page.getByRole('radio', { name: '粒子', exact: true }).check()
    await page.keyboard.press('Escape')

    const created = page.waitForResponse(
      (r) => r.url().endsWith('/api/sessions') && r.request().method() === 'POST',
    )
    await button('开始对话').click()
    sessionId = (await (await created).json()).id
    await expect(button('关闭麦克风')).toBeVisible()
    await transcript('帮我查一下昨天的订单')

    // The meteor list must mirror the real session intents, not a static list.
    await expect
      .poll(
        async () =>
          (await state()).sessions.find((s) => s.id === sessionId)?.intents.length ?? 0,
        { timeout: 8000 },
      )
      .toBeGreaterThan(0)
    await expect(page.locator('.meteor').first()).toBeVisible()

    // Particle engine: an anchor carries a stage marker and the engine appends
    // its own canvas to the anchor (the sound-field orb lives outside .meteors).
    await expect(page.locator('.meteor[data-stage]').first()).toBeAttached()
    await expect(page.locator('.meteors canvas').first()).toBeAttached()

    // After the signal expires the component unmounts; cleanup must remove the
    // engine canvas and stage marker with no orphan left behind.
    await expect.poll(async () => page.locator('.meteors canvas').count(), { timeout: 8000 }).toBe(0)
    await expect
      .poll(async () => page.locator('.meteor[data-stage]').count(), { timeout: 8000 })
      .toBe(0)
    expect(errors).toEqual([])
  } finally {
    if (sessionId) await request.post('/api/sessions/' + sessionId + '/end', { data: {} })
  }
})

test('窄屏、英文、深色下声场设置与渲染无 pageerror', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.setViewportSize({ width: 390, height: 700 })
  await page.goto('/studio#voice')
  await prefsButton(page).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.getByRole('radio', { name: 'Particles', exact: true })).toBeAttached()
  await page.getByRole('radio', { name: 'Particles', exact: true }).check()
  await expect(page.locator('html')).toHaveAttribute('data-sound-style', 'particles')
  await page.keyboard.press('Escape')
  await expect(page.locator('canvas.sound-field')).toBeAttached()
  expect(errors).toEqual([])
})

test('reduced-motion 下进入语音视图不挂引擎画布、声场静态渲染、无 pageerror', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await browserSpeechFixture(page)
  await page.goto('/studio#voice')
  const field = page.locator('canvas.sound-field')
  await expect(field).toBeAttached()
  await expect(field).toHaveAttribute('data-raf', '0')
  await expect(page.locator('.meteor[data-stage] canvas')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('隐藏标签页时声场 RAF 显式暂停，回到前台恢复，无 pageerror', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await browserSpeechFixture(page)
  await page.goto('/studio#voice')
  const field = page.locator('canvas.sound-field')
  await expect(field).toBeAttached()
  await expect(field).toHaveAttribute('data-raf', '1')

  // Simulate a background tab: stub visibility state and dispatch the change the
  // component listens to. The loop must cancel rather than keep scheduling RAF.
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(field).toHaveAttribute('data-raf', '0')

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true })
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(field).toHaveAttribute('data-raf', '1')
  expect(errors).toEqual([])
})
