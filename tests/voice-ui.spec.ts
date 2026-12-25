import { test, expect, type Page } from '@playwright/test'
import type { State } from '../shared'

async function browserSpeechFixture(page: Page) {
  // Keep a real Web Audio graph and a silent stream. Drive transcripts and
  // utterance completion explicitly, without contacting a cloud speech service.
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext()
      return context.createMediaStreamDestination().stream
    }
    Object.defineProperty(window, 'SpeechRecognition', {
      value: class {
        onresult!: (result: unknown) => void
        receive = (event: Event) => {
          const { transcript, isFinal, confidence } = (event as CustomEvent).detail
          this.onresult({ resultIndex: 0, results: [{ 0: { transcript, confidence }, length: 1, isFinal }] })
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
    let active: SpeechSynthesisUtterance | undefined
    const record = (action: string) => {
      history.push(action)
      document.body.dataset.speech = history.join(' ')
    }
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        speak(u: SpeechSynthesisUtterance) {
          active = u
          record('speak')
        },
        pause() {
          record('pause')
        },
        resume() {
          record('resume')
        },
        cancel() {
          active = undefined
          record('cancel')
        },
      },
    })
    window.addEventListener('finishUtterance', () => {
      active?.dispatchEvent(new Event('end'))
      active = undefined
      record('finish')
    })
  })
}

test('模拟浏览器识别和播报，附和恢复播报，修正打断，关闭打断后顺序提交', async ({ page, request }) => {
  const state = async (): Promise<State> => (await request.get('/api/state')).json()
  const { interruption } = await state()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const transcript = (transcript: string, isFinal = true, confidence?: number) =>
    page.evaluate(
      (detail) => {
        window.dispatchEvent(new CustomEvent('transcript', { detail }))
      },
      { transcript, isFinal, confidence },
    )
  const history = page.locator('body')
  let sessionId = ''
  try {
    await browserSpeechFixture(page)
    await page.goto('/studio#voice')
    const created = page.waitForResponse(
      (r) => r.url().endsWith('/api/sessions') && r.request().method() === 'POST',
    )
    await button('开始对话').click()
    sessionId = (await (await created).json()).id
    await expect(button('关闭麦克风')).toBeVisible()
    const greeting = page.waitForRequest('**/api/sessions/' + sessionId + '/messages')
    await transcript('你好', true, 0.83)
    expect((await greeting).postDataJSON().recognition).toEqual({ confidence: 0.83 })
    await expect(history).toHaveAttribute('data-speech', 'speak')
    await transcript('知道', false)
    await expect(history).toHaveAttribute('data-speech', 'speak pause')
    const acknowledgement = page.waitForRequest('**/api/sessions/' + sessionId + '/messages')
    await transcript('知道了', true, 0)
    expect((await acknowledgement).postDataJSON()).not.toHaveProperty('recognition')
    await expect(history).toHaveAttribute('data-speech', 'speak pause resume')
    await expect(page.locator('.caption.user').last()).toContainText('知道了')
    await transcript('不是这个订单，我指的是 SC20260519')
    await expect(history).toHaveAttribute('data-speech', 'speak pause resume cancel speak')
    await expect
      .poll(
        async () =>
          (await state()).events.filter((e) => e.sessionId === sessionId && e.type === 'runtime.interrupted')
            .length,
      )
      .toBe(1)
    const changed = await request.post('/api/interruption', { data: { ...interruption, mode: 'off' } })
    expect(changed.ok()).toBeTruthy()
    // Exercise an independent call under the saved policy.
    await button('结束通话').click()
    await expect(button('重新开始')).toBeVisible()
    await page.reload()
    const next = page.waitForResponse(
      (r) => r.url().endsWith('/api/sessions') && r.request().method() === 'POST',
    )
    await button('开始对话').click()
    sessionId = (await (await next).json()).id
    await expect(button('关闭麦克风')).toBeVisible()
    await transcript('你好')
    await expect(history).toHaveAttribute('data-speech', 'speak')
    await transcript('查询订单 SC20260519')
    await page.evaluate(() => window.dispatchEvent(new Event('finishUtterance')))
    await expect(history).toHaveAttribute('data-speech', 'speak finish speak')
    await expect(page.locator('.caption.assistant').last()).toContainText('已发货')
    expect(
      (await state()).events.some((e) => e.sessionId === sessionId && e.type === 'runtime.interrupted'),
    ).toBeFalsy()
  } finally {
    if (sessionId) await request.post('/api/sessions/' + sessionId + '/end', { data: {} })
    await request.post('/api/interruption', { data: interruption })
  }
})
