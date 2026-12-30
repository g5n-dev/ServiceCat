import { newWorkspace } from './commitFixture'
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

test('空态占位在实时转写期间隐藏，无消息且无转写时恢复显示', async ({ page, request }) => {
  const state = async (): Promise<State> => (await request.get('/api/state')).json()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const transcript = (transcript: string, isFinal = true) =>
    page.evaluate(
      (detail) => {
        window.dispatchEvent(new CustomEvent('transcript', { detail }))
      },
      { transcript, isFinal },
    )
  const empty = page.locator('.no-caption')
  const interimLine = page.locator('.captions .muted')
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

    // 无消息、无转写草稿：空态占位显示。
    await expect(empty).toBeVisible()

    // 实时转写（interim）到达：隐藏空态，显示转写草稿。
    await transcript('查订单 SC20260519', false)
    await expect(empty).toHaveCount(0)
    await expect(interimLine).toContainText('查订单 SC20260519')

    // 终稿提交后 interim 清空并落为用户消息，空态保持隐藏。
    await transcript('查订单 SC20260519')
    await expect(page.locator('.caption.user').last()).toContainText('查订单 SC20260519')
    await expect(empty).toHaveCount(0)
    expect((await state()).sessions.find((s) => s.id === sessionId)?.messages.length).toBeGreaterThan(0)
  } finally {
    if (sessionId) await request.post('/api/sessions/' + sessionId + '/end', { data: {} })
  }
})

for (const stage of ['opening', 'outbound'])
  test(
    '呼出语音在' + (stage === 'opening' ? '开场' : '确认后') + '关闭打断时仍允许终稿退订，不等待播报结束',
    async ({ page }) => {
      const { prefix } = await newWorkspace(page)
      const read = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
      const base = (await read()).interruption
      const saved = await page.request.post(prefix + '/api/interruption', {
        data: {
          ...base,
          phone: {
            opening: { ...base, mode: stage === 'opening' ? 'off' : 'semantic' },
            outbound: { ...base, mode: 'off', noiseMultiplier: 6, threshold: 0.03 },
          },
        },
      })
      expect(saved.ok()).toBeTruthy()
      await browserSpeechFixture(page)
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      const transcript = (transcript: string, isFinal = true) =>
        page.evaluate(
          (detail) => {
            window.dispatchEvent(new CustomEvent('transcript', { detail }))
          },
          { transcript, isFinal },
        )
      await page.goto(prefix + '/studio#voice?tab=phone')
      await button('呼出').click()
      await button('模拟呼出').click()
      await button('客户接听').click()
      await expect(page.locator('body')).toHaveAttribute('data-speech', 'speak')
      await button('打开麦克风').click()
      await expect(button('关闭麦克风')).toBeVisible()
      if (stage === 'outbound') {
        await transcript('好的')
        await expect(page.locator('.phone-phase')).toContainText('通话中')
        await expect(page.locator('body')).toHaveAttribute('data-speech', 'speak cancel speak')
        await expect(button('关闭麦克风')).toBeVisible()
      }
      await expect(page.locator('.phone-policy')).toContainText('关闭打断')
      await transcript('不要再来电', false)
      await expect(page.locator('.captions')).toContainText('不要再来电')
      expect((await read()).sessions[0].status).toBe('active')
      await transcript('取消订单 SC20260518')
      await transcript('不要再来电')
      await expect(page.locator('.voice-stage h1')).toHaveText('已退订')
      await expect(page.locator('body')).toHaveAttribute('data-speech', /cancel$/)
      const { sessions, tasks } = await read()
      expect(sessions[0].messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(
        stage === 'opening' ? ['不要再来电'] : ['好的', '不要再来电'],
      )
      expect(tasks).toHaveLength(0)
    },
  )

test('语音交互看板只显示本机播报，不产生客户播放回执', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await browserSpeechFixture(page)
  await page.goto(prefix + '/studio#voice')
  const board = page.getByRole('region', { name: '对话看板' })
  await board.getByRole('switch', { name: '语音处理' }).click()
  await page.getByRole('button', { name: '开始对话', exact: true }).click()
  await expect(page.getByRole('button', { name: '关闭麦克风', exact: true })).toBeVisible()
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('transcript', { detail: { transcript: '你好', isFinal: true } })),
  )
  await expect(page.locator('body')).toHaveAttribute('data-speech', 'speak')
  await expect(board).toContainText('本机播报')
  await page.evaluate(() => window.dispatchEvent(new Event('finishUtterance')))
  await expect(board).toContainText('播放完成')
  await expect(board).not.toContainText('浏览器报告播完')
  const state: State = await (await page.request.get(prefix + '/api/state')).json()
  expect(state.events.some((e) => e.type === 'voice.playback')).toBe(false)
  await page.getByRole('button', { name: '结束通话', exact: true }).click()
})
