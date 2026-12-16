import { once } from 'node:events'
import express from 'express'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

// Local silent audio and synthetic browser transcripts. Only the loopback
// completion response is held; actual turns, SSE and delivery are untouched.
async function prepare(page: Page, guest: boolean) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const provider = express().use(express.json())
  let finish: () => void = () => {
    throw Error('No generation')
  }
  let calls = 0
  provider.post('/v1/chat/completions', (_, res) => {
    res.type('text/event-stream')
    const chunk = (content: string) =>
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
    calls++
    chunk('请留意')
    finish = () => {
      chunk('签收短信。')
      res.end('data: [DONE]\n\n')
    }
  })
  const server = provider.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const close = () => {
    server.closeAllConnections()
    server.close()
  }
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('Missing local address')
    const model = await page.request.post(api + '/models', {
      data: {
        kind: 'chat',
        provider: 'openai',
        name: 'local',
        model: 'stub',
        baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
        active: true,
        stream: true,
      },
    })
    expect(model.status()).toBe(201)
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const context = new AudioContext()
        const source = context.createMediaStreamDestination()
        const track = source.stream.getAudioTracks()[0]
        const stop = track.stop.bind(track)
        track.stop = () => {
          stop()
          void context.close()
        }
        return source.stream
      }
      Object.defineProperty(window, 'SpeechRecognition', {
        value: class {
          onresult!: (v: unknown) => void
          receive = (e: Event) => {
            const { transcript, isFinal } = (e as CustomEvent).detail
            this.onresult({ resultIndex: 0, results: [{ 0: { transcript }, isFinal }] })
          }
          start() {
            window.addEventListener('words', this.receive)
          }
          abort() {
            window.removeEventListener('words', this.receive)
          }
        },
      })
      const record = (s: string) => {
        document.body.dataset.read = (document.body.dataset.read || '') + s
      }
      Object.defineProperty(window, 'speechSynthesis', {
        value: {
          speak: (u: SpeechSynthesisUtterance) => record(u.text),
          pause: () => record('[pause]'),
          resume: () => record('[resume]'),
          cancel: () => record('[cancel]'),
        },
      })
    })
    const speak = (transcript: string, isFinal = true) =>
      page.evaluate((detail) => window.dispatchEvent(new CustomEvent('words', { detail })), {
        transcript,
        isFinal,
      })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const endpoint = api + (guest ? '/client' : '') + '/sessions'
    await page.goto(prefix + (guest ? '/chat' : '/studio#voice'))
    if (guest) await button('以访客身份咨询').click()
    const create = page.waitForResponse((r) => r.url().endsWith(endpoint) && r.request().method() === 'POST')
    await button(guest ? '语音咨询' : '开始对话').click()
    const { id } = await (await create).json()
    const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
    const session = async () => (await state()).sessions.find((s) => s.id === id)!
    const sent = (text: string) =>
      page.waitForResponse(
        (r) =>
          r.url().endsWith(endpoint + '/' + id + '/messages') && r.request().postDataJSON()?.text === text,
      )
    await expect(button(guest ? '静音' : '关闭麦克风')).toBeVisible()
    const first = sent('你好')
    await speak('你好')
    await expect(page.locator(guest ? '.voice-call' : '.caption.assistant')).toContainText('请留意')
    const ack = sent('知道了')
    await speak('知道了')
    expect((await ack).ok()).toBe(true)
    await expect.poll(async () => (await session()).messages.at(-1)?.text).toBe('知道了')
    return { finish, button, speak, sent, session, calls: () => calls, close, first }
  } catch (e) {
    close()
    throw e
  }
}

for (const guest of [false, true])
  test((guest ? '访客' : '工作台') + '在回复生成期间附和，完整回复仍播报一次', async ({ page }) => {
    const a = await prepare(page, guest)
    try {
      expect((await a.session()).messages.find((m) => m.role === 'assistant')?.streaming).toBeTruthy()
      a.finish()
      expect((await a.first).ok()).toBe(true)
      await expect(page.locator('body')).toHaveAttribute('data-read', '请留意签收短信。')
      await expect(page.locator(guest ? '.voice-call' : '.caption.assistant')).toContainText(
        '请留意签收短信。',
      )
      const ack = a.sent('谢谢')
      await a.speak('谢谢')
      expect((await ack).ok()).toBe(true)
      if (guest) {
        await expect(page.locator('.voice-call')).toContainText('请留意签收短信。')
      } else {
        await expect(page.locator('.caption.user')).toHaveCount(3)
        await expect(page.locator('.caption.user').last()).toContainText('谢谢')
      }
      expect(a.calls()).toBe(1)
      await expect(page.locator('body')).toHaveAttribute('data-read', '请留意签收短信。')
    } finally {
      a.close()
    }
  })

test('流式回复在附和前缀期间完成，等终稿确认后开始播报', async ({ page }) => {
  const a = await prepare(page, false)
  try {
    await a.speak('明白', false)
    await expect(page.locator('.v-status')).toContainText('明白')
    a.finish()
    expect((await a.first).ok()).toBe(true)
    const reply = page.locator('.caption.assistant')
    await expect(reply.getByRole('button', { name: '朗读' })).toBeVisible()
    await expect(page.locator('body')).not.toHaveAttribute('data-read', /.+/)
    const ack = a.sent('明白了')
    await a.speak('明白了')
    expect((await ack).ok()).toBe(true)
    await expect(page.locator('body')).toHaveAttribute('data-read', '请留意签收短信。')
    expect(a.calls()).toBe(1)
  } finally {
    a.close()
  }
})

test('附和后主动打断仍可用，保留片段不自动朗读，允许手工回听', async ({ page }) => {
  const a = await prepare(page, false)
  try {
    await expect(page.locator('.caption.user').last()).toContainText('知道了')
    const stop = a.button('打断')
    await expect(stop).toBeEnabled()
    const interrupted = page.waitForResponse('**/sessions/*/interrupt')
    await stop.click()
    expect((await interrupted).ok()).toBe(true)
    expect((await a.first).ok()).toBe(true)
    const replay = page.locator('.caption.assistant').getByRole('button', { name: '朗读' })
    await expect(replay).toBeVisible()
    await expect(stop).toBeDisabled()
    await expect(page.locator('body')).not.toHaveAttribute('data-read', /.+/)
    await replay.click()
    await expect(page.locator('body')).toHaveAttribute('data-read', '请留意')
  } finally {
    a.close()
  }
})

test('访客附和词未识别完整时关闭麦克风，原播报恢复且不提交半句话', async ({ page }) => {
  const a = await prepare(page, true)
  try {
    a.finish()
    expect((await a.first).ok()).toBe(true)
    const history = page.locator('body')
    await expect(history).toHaveAttribute('data-read', '请留意签收短信。')
    await a.speak('知道', false)
    await expect(history).toHaveAttribute('data-read', '请留意签收短信。[pause]')
    await a.button('静音').click()
    await expect(a.button('打开麦克风')).toBeVisible()
    await expect(history).toHaveAttribute('data-read', '请留意签收短信。[pause][resume]')
    await a.button('打断').click()
    await expect(history).toHaveAttribute('data-read', '请留意签收短信。[pause][resume][cancel]')
    expect((await a.session()).messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual([
      '你好',
      '知道了',
    ])
  } finally {
    a.close()
  }
})

test('访客持续附和超过回执窗口，等待时静音仍可收听一次，返回文字后再进语音不重播', async ({ page }) => {
  await page.clock.install()
  const a = await prepare(page, true)
  try {
    const call = page.locator('.voice-call')
    await page.evaluate(() => {
      for (let i = 0; i < 72; i++)
        window.dispatchEvent(new CustomEvent('words', { detail: { transcript: '嗯嗯', isFinal: true } }))
    })
    await expect.poll(async () => (await a.session()).messages.length).toBe(75)
    // A delayed response hint must not replace the already-visible stream.
    await page.clock.fastForward(2500)
    await expect(call).toContainText('请留意')
    await a.speak('知道', false)
    await expect(call).toContainText('知道')
    await a.button('静音').click()
    await expect(a.button('打开麦克风')).toBeVisible()
    a.finish()
    expect((await a.first).ok()).toBeTruthy()
    const history = page.locator('body')
    await expect(history).toHaveAttribute('data-read', '请留意签收短信。')
    await a.button('返回文字').click()
    await expect(page.locator('.portal-turn.user')).toHaveCount(74)
    await a.button('语音咨询').click()
    await expect(a.button('静音')).toBeVisible()
    await expect(call).toContainText('请留意签收短信。')
    await expect(history).toHaveAttribute('data-read', '请留意签收短信。[cancel]')
    expect(a.calls()).toBe(1)
  } finally {
    a.close()
  }
})

test('访客等待权限时可以取消，迟到的授权释放设备且不会关闭正在使用的新麦克风', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.addInitScript(() => {
    let attempts = 0
    navigator.mediaDevices.getUserMedia = async () => {
      const attempt = ++attempts
      document.body.dataset.attempt = String(attempt)
      if (attempt === 1)
        await new Promise((resolve) => window.addEventListener('grant', resolve, { once: true }))
      const context = new AudioContext()
      const source = context.createMediaStreamDestination()
      const track = source.stream.getAudioTracks()[0]
      const stop = track.stop.bind(track)
      track.stop = () => {
        stop()
        document.body.dataset.released = (document.body.dataset.released || '') + attempt
        void context.close()
      }
      return source.stream
    }
    Object.defineProperty(window, 'SpeechRecognition', {
      value: class {
        start() {}
        abort() {}
      },
    })
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const body = page.locator('body')
  await page.goto(prefix + '/chat')
  await button('以访客身份咨询').click()
  await button('语音咨询').click()
  await expect(body).toHaveAttribute('data-attempt', '1')
  await expect(page.locator('.voice-call h1')).toHaveText('等待麦克风权限')
  await button('取消开启麦克风').click()
  await expect(page.locator('.voice-call h1')).toHaveText('麦克风已关闭')
  await button('打开麦克风').click()
  await expect(button('静音')).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('grant')))
  await expect(body).toHaveAttribute('data-released', '1')
  await expect(page.locator('.voice-call h1')).toHaveText('正在聆听')
  await button('静音').click()
  await expect(body).toHaveAttribute('data-released', '12')
})

test('访客浏览器识别遵循刚保存的附和词，服务端仅返回本段判定，不向其他访客开放', async ({
  page,
  browser,
  baseURL,
}) => {
  const a = await prepare(page, true)
  const studio = await page.context().newPage()
  const other = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
  try {
    const prefix = new URL(page.url()).pathname.replace(/\/chat$/, '')
    const session = await a.session()
    const path = prefix + '/api/client/sessions/' + session.id + '/speech'
    await studio.goto(prefix + '/studio#voice?tab=interruptions')
    const input = studio.getByLabel('短暂附和词组')
    await input.fill((await input.inputValue()) + '，我在听呀')
    const saved = studio.waitForResponse((r) => r.url().endsWith('/api/interruption'))
    await studio.getByRole('button', { name: '保存设置', exact: true }).click()
    expect((await saved).ok()).toBeTruthy()
    const projection = await (await page.request.get(prefix + '/api/client/state')).json()
    expect(projection.voice).toEqual({ mode: 'semantic', asr: false, tts: false })
    expect(JSON.stringify(projection)).not.toContain('我在听呀')
    const login = await other.request.post(prefix + '/api/client/auth/guest', { data: {} })
    expect(login.ok()).toBeTruthy()
    expect((await other.request.post(path, { data: { text: '我在听呀', partial: false } })).status()).toBe(
      403,
    )
    let interrupts = 0
    page.on('request', (r) => {
      if (r.url().endsWith('/interrupt')) interrupts++
    })
    const ack = a.sent('我在听呀')
    for (const [text, kind] of [
      ['我在听', 'pending'],
      ['我在听呀', 'backchannel'],
    ]) {
      const decision = page.waitForResponse((r) => r.url().endsWith(path))
      await a.speak(text, kind === 'backchannel')
      expect(await (await decision).json()).toEqual({ mode: 'semantic', kind })
    }
    expect((await ack).ok()).toBe(true)
    expect((await a.session()).messages.find((m) => m.role === 'assistant')?.streaming).toBeTruthy()
    a.finish()
    expect((await a.first).ok()).toBeTruthy()
    await expect(page.locator('body')).toHaveAttribute('data-read', '请留意签收短信。')
    expect(interrupts).toBe(0)
    expect(a.calls()).toBe(1)
  } finally {
    a.close()
    await other.close()
  }
})

test('访客终稿纠正了临时误识别，迟到的打断判定不能截断仍在生成的回复', async ({ page }) => {
  const a = await prepare(page, true)
  let release!: () => void
  const gate = new Promise<void>((done) => {
    release = done
  })
  try {
    const requests: string[] = []
    let interrupts = 0
    page.on('request', (request) => {
      if (request.url().endsWith('/interrupt')) interrupts++
    })
    // Delay only the transport. Each decision is made by the real tenant.
    await page.route('**/api/client/sessions/*/speech', async (route) => {
      const text = route.request().postDataJSON().text
      requests.push(text)
      const response = await route.fetch()
      if (text === '停一下') await gate
      await route.fulfill({ response })
    })
    await a.speak('停一下', false)
    await expect.poll(() => requests.length).toBe(1)
    await a.speak('停', false)
    const ack = a.sent('收到')
    await a.speak('收到')
    release()
    expect((await ack).ok()).toBeTruthy()
    expect(requests).toEqual(['停一下', '收到'])
    expect((await a.session()).messages.find((m) => m.role === 'assistant')?.streaming).toBeTruthy()
    a.finish()
    expect((await a.first).ok()).toBeTruthy()
    await expect(page.locator('body')).toHaveAttribute('data-read', '请留意签收短信。')
    expect(interrupts).toBe(0)
    expect(a.calls()).toBe(1)
  } finally {
    release()
    a.close()
  }
})
