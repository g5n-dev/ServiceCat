import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import { newWorkspace } from './commitFixture'

async function guest(page: Page, tts = true) {
  const { prefix } = await newWorkspace(page)
  const sockets: WebSocketRoute[] = []
  const errors: string[] = []
  const submissions: string[] = []
  const reads: string[] = []
  let frames = 0
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('request', (request) => {
    if (/\/sessions\/[^/]+\/(messages|partial)$/.test(request.url())) submissions.push(request.url())
  })
  await page.route('**/api/client/models/speech', async (route) => {
    reads.push(route.request().postDataJSON().text)
    await route.fulfill({ contentType: 'audio/wav', body: Buffer.alloc(128) })
  })
  await page.routeWebSocket(/\/api\/client\/voice\//, (socket) => {
    sockets.push(socket)
    socket.onMessage(() => frames++)
  })
  // Use a real worklet and a silent track. Change only the public capability
  // projection, then replay the same assistant receipt the server would publish.
  await page.addInitScript((tts) => {
    navigator.mediaDevices.getUserMedia = async () => {
      document.documentElement.dataset.mics = String(Number(document.documentElement.dataset.mics || 0) + 1)
      const ctx = new AudioContext()
      const stream = ctx.createMediaStreamDestination().stream
      const track = stream.getAudioTracks()[0]
      const stop = track.stop.bind(track)
      track.stop = () => {
        stop()
        void ctx.close()
      }
      return stream
    }
    Object.defineProperty(window, 'Audio', {
      value: class {
        onended?: () => void
        constructor(private url: string) {}
        play() {
          const body = document.body.dataset
          body.played = (body.played || '') + (this.url.startsWith('data:audio/wav;') ? 'native' : 'tts')
          if (body.hold) window.addEventListener('audio-ended', () => this.onended?.(), { once: true })
          else queueMicrotask(() => this.onended?.())
          return Promise.resolve()
        }
        pause() {}
      },
    })
    window.EventSource = class extends EventSource {
      constructor(url: string | URL) {
        super(url)
        let available = true
        window.addEventListener('disable-test-voice', () => {
          available = false
          this.dispatchEvent(new MessageEvent('patch', { data: '{"sessions":[]}' }))
        })
        const project = (event: MessageEvent) => {
          const payload = JSON.parse(event.data)
          payload.voice = { mode: 'semantic', asr: false, tts, realtime: available, earlyVoice: available }
          Object.defineProperty(event, 'data', { value: JSON.stringify(payload) })
        }
        this.addEventListener('snapshot', project)
        this.addEventListener('patch', project)
        window.addEventListener('server-reply', (event) => {
          const data = JSON.stringify({ sessions: [(event as CustomEvent).detail] })
          this.dispatchEvent(new MessageEvent('patch', { data }))
        })
      }
    }
  }, tts)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(prefix + '/chat')
  await button('以访客身份咨询').click()
  await expect(button('三段式级联')).toHaveAttribute('aria-pressed', 'true')
  const connect = async (index: number, method: 'native' | 'hybrid', early = false) => {
    await expect.poll(() => sockets.length).toBe(index + 1)
    const ws = sockets[index]
    const url = new URL(ws.url())
    expect(url.searchParams.get('method')).toBe(method)
    expect(url.searchParams.get('early')).toBe(early ? '1' : null)
    const send = (type: string, extra: object = {}) =>
      ws.send(JSON.stringify({ type, speechId: 's-' + index, mode: 'semantic', ...extra }))
    send('ready', { method, early })
    await expect(page.getByRole('button', { name: /^(静音|Mute)$/ })).toBeVisible()
    return send
  }
  const messages: object[] = []
  async function reply(id: string, text: string, nativeVoice = false, status = 'active') {
    const url = new URL(sockets.at(-1)!.url())
    messages.push({ id, role: 'assistant', text, nativeVoice, createdAt: Date.now() })
    await page.evaluate((detail) => window.dispatchEvent(new CustomEvent('server-reply', { detail })), {
      id: url.pathname.split('/').at(-1),
      name: '访客',
      channel: 'voice',
      status,
      messages,
    })
    await expect(page.locator('.voice-call')).toContainText(text)
  }
  return { sockets, errors, reads, submissions, frames: () => frames, button, connect, reply }
}

test('访客语音 · 预判只展示，混合语音仅合成一次，切换原声不重复投递也不播放迟到音频', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 })
  const { button, connect, reply, reads, errors, submissions, frames, sockets } = await guest(page)
  const early = page.getByRole('checkbox', { name: /提前识别意图/ })
  await button('混合语音').click()
  await expect(early).not.toBeChecked()
  await early.check()
  await button('语音咨询').click()
  const hybrid = await connect(0, 'hybrid', true)
  await expect.poll(frames).toBeGreaterThan(0)
  await expect(early).toBeDisabled()
  hybrid('start')
  hybrid('partial', {
    text: '查物流',
    estimate: { labels: ['物流查询'], source: 'both', missing: ['订单号'] },
  })
  const hint = page.locator('.guest-voice-estimate')
  await expect(hint).toContainText('规则和模型')
  await expect(hint).toContainText('待补充 订单号')
  await expect(page.locator('.voice-call')).toContainText('查物流')
  hybrid('final', { text: '查订单', routed: 'workspace' })
  await expect(hint).toHaveCount(0)
  await reply('reply-1', '请提供订单号。')
  await expect(page.locator('body')).toHaveAttribute('data-played', 'tts')
  await button('端到端实时语音').click()
  const native = await connect(1, 'native')
  native('start')
  native('final', { text: '你好', routed: 'native' })
  const packet = { messageId: 'reply-2', audio: 'data:audio/wav;base64,AAAA' }
  native('audio', packet)
  native('audio', packet)
  native('partial', { text: '旧的转写' })
  await reply('reply-2', '你好，请问有什么需要？', true)
  await expect(page.locator('body')).toHaveAttribute('data-played', 'ttsnative')
  await expect(page.locator('.voice-call')).not.toContainText('旧的转写')
  await expect(
    page.locator('.portal-stream').evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).resolves.toBe(true)
  await button('静音').click()
  await button('混合语音').click()
  await expect(button('打开麦克风')).toBeVisible()
  await expect(early).not.toBeChecked()
  expect(sockets).toHaveLength(2)
  expect(reads).toEqual(['请提供订单号。'])
  expect(submissions).toEqual([])
  expect(errors).toEqual([])
})

test('访客语音 · 模式握手不匹配时不发送麦克风音频，人工接管后停麦', async ({ page }) => {
  const { sockets, frames, button, connect, reply, errors } = await guest(page, false)
  await expect(button('混合语音')).toBeDisabled()
  await button('端到端实时语音').click()
  await button('语音咨询').click()
  const invalid = [
    {},
    { method: 'native' },
    { method: 'native', early: 'true' },
    { method: 'native', early: true },
  ]
  for (const [i, fields] of invalid.entries()) {
    await expect.poll(() => sockets.length).toBe(i + 1)
    sockets[i].send(JSON.stringify({ type: 'ready', ...fields }))
    await expect(page.locator('.voice-call')).toContainText('语音模式未获确认')
    expect(frames()).toBe(0)
    await button('打开麦克风').click()
  }
  const native = await connect(invalid.length, 'native')
  native('start')
  native('final', { text: '转人工', routed: 'workspace' })
  await reply('takeover', '已转接人工', false, 'human')
  await expect(button('打开麦克风')).toBeVisible()
  await expect(button('端到端实时语音')).toBeDisabled()
  await expect(button('三段式级联')).toHaveAttribute('aria-pressed', 'true')
  expect(errors).toEqual([])
})

test('访客语音 · 小屏横竖切换后仍能看到预判、静音和返回文字，设置保留', async ({ page }) => {
  const { button, connect, errors } = await guest(page)
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('servicecat.preferences.v1:'))
        localStorage.setItem(key, JSON.stringify({ language: 'en', mode: 'dark', skin: 'violet' }))
    }
  })
  await page.setViewportSize({ width: 568, height: 320 })
  await page.reload()
  await button('Voice mode · Cascade').click()
  await button('Hybrid').click()
  await page.getByRole('checkbox', { name: 'Preview intent' }).check()
  await page.keyboard.press('Escape')
  await expect(button('Voice mode · Hybrid Preview intent')).toBeInViewport({ ratio: 1 })
  await expect(page.getByRole('textbox')).toBeInViewport({ ratio: 1 })
  await button('Voice chat').click()
  const send = await connect(0, 'hybrid', true)
  send('start')
  send('partial', {
    text: 'Where is my delivery?',
    estimate: { labels: ['物流查询'], source: 'both', missing: ['订单号'] },
  })
  const hint = page.locator('.guest-voice-estimate')
  await expect(hint).toContainText('Order number')
  for (const [width, height] of [
    [568, 320],
    [320, 568],
    [720, 320],
  ]) {
    await page.setViewportSize({ width, height })
    await expect(hint).toBeInViewport({ ratio: 1 })
    await expect(button('Mute')).toBeInViewport({ ratio: 1 })
    await expect(page.locator('.voice-call > .row')).toBeInViewport({ ratio: 1 })
    if (width > height) {
      const visual = page.locator('.voice-call .sound-field')
      await expect(visual).toBeInViewport({ ratio: 1 })
      const left = (await visual.boundingBox())!
      expect(left.x + left.width).toBeLessThanOrEqual((await hint.boundingBox())!.x)
    }
    await expect(
      page.locator('.portal-stream').evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).resolves.toBe(true)
  }
  expect(errors).toEqual([])
})

test('访客原声 · 连续起话时保留前一轮，附和后恢复，新请求打断，下一轮终稿后丢弃旧音频', async ({ page }) => {
  const { button, connect, errors, submissions } = await guest(page)
  await button('端到端实时语音').click()
  await button('语音咨询').click()
  const send = await connect(0, 'native')
  const body = page.locator('body')
  const packet = { messageId: 'hello', audio: 'data:audio/wav;base64,AAAA' }
  send('start', { speechId: 'a' })
  send('start', { speechId: 'b' })
  send('final', { speechId: 'a', text: '你好', routed: 'native' })
  send('audio', { speechId: 'a', ...packet })
  send('partial', { speechId: 'b', text: '嗯', kind: 'backchannel' })
  await expect(page.locator('.voice-call')).toContainText('嗯')
  await expect(body).not.toHaveAttribute('data-played', /.+/)
  send('final', { speechId: 'b', text: '嗯', kind: 'backchannel', routed: 'workspace' })
  await expect(body).toHaveAttribute('data-played', 'native')

  send('start', { speechId: 'c' })
  send('start', { speechId: 'd' })
  send('final', { speechId: 'c', text: '你好', routed: 'native' })
  send('audio', { speechId: 'c', ...packet })
  send('final', { speechId: 'd', text: '查物流', kind: 'normal', routed: 'workspace' })
  send('start', { speechId: 'e' })
  send('final', { speechId: 'e', text: '您好', routed: 'native' })
  send('start', { speechId: 'f' })
  send('final', { speechId: 'f', text: '嗯', kind: 'backchannel', routed: 'workspace' })
  send('audio', { speechId: 'e', ...packet })
  send('start', { speechId: 'g' })
  send('partial', { speechId: 'g', text: '查订单' })
  await expect(page.locator('.voice-call')).toContainText('查订单')
  await expect(body).toHaveAttribute('data-played', 'native')
  expect(submissions).toEqual([])
  expect(errors).toEqual([])
})

test('访客原声 · 关闭打断后，重叠话段依次播报', async ({ page }) => {
  const { button, connect, errors } = await guest(page)
  await button('端到端实时语音').click()
  await button('语音咨询').click()
  const send = await connect(0, 'native')
  const body = page.locator('body')
  await page.evaluate(() => {
    document.body.dataset.hold = '1'
  })
  for (const speechId of ['a', 'b']) send('start', { speechId, mode: 'off' })
  for (const speechId of ['a', 'b']) {
    send('final', { speechId, text: '你好', routed: 'native', mode: 'off' })
    send('audio', {
      speechId,
      messageId: 'answer-' + speechId,
      audio: 'data:audio/wav;base64,AAAA',
      mode: 'off',
    })
  }
  send('start', { speechId: 'c', mode: 'off' })
  send('partial', { speechId: 'c', text: '新一轮', mode: 'off' })
  await expect(page.locator('.voice-call')).toContainText('新一轮')
  await expect(body).toHaveAttribute('data-played', 'native')
  await page.evaluate(() => window.dispatchEvent(new Event('audio-ended')))
  await expect(body).toHaveAttribute('data-played', 'nativenative')
  expect(errors).toEqual([])
})

test('紧凑模式可直接开始指定语音一次，选择、关闭、刷新和提前识别不会开麦', async ({ page }, info) => {
  const { button, errors, sockets, connect, submissions } = await guest(page)
  await page.setViewportSize({ width: 320, height: 568 })
  const open = button('语音模式 · 三段式级联')
  const start = button('打开麦克风并通话')
  await open.click()
  await button('端到端实时语音').click()
  await page.keyboard.press('Escape')
  await expect(button('语音模式 · 端到端实时语音')).toBeVisible()
  await page.reload()
  await open.click()
  await button('混合语音').click()
  await page.getByRole('checkbox', { name: '提前识别意图' }).check()
  await expect(start).toBeInViewport({ ratio: 1 })
  await page.setViewportSize({ width: 568, height: 320 })
  await expect(start).toBeInViewport({ ratio: 1 })
  await page.screenshot({ animations: 'disabled', path: info.outputPath('quick-join.png') })
  expect(sockets).toHaveLength(0)
  expect(await page.locator('html').getAttribute('data-mics')).toBeNull()
  await start.click()
  await connect(0, 'hybrid', true)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('html')).toHaveAttribute('data-mics', '1')
  await button('返回文字').click()
  await expect(button('语音咨询')).toBeVisible()
  await page.reload()
  await expect(open).toBeVisible()
  expect(await page.locator('html').getAttribute('data-mics')).toBeNull()
  expect(sockets).toHaveLength(1)
  expect(submissions).toEqual([])
  expect(errors).toEqual([])
})

test('选择实时语音后建会期间该方式被撤下，不改用其他方式打开麦克风', async ({ page }) => {
  const { button, sockets, errors } = await guest(page)
  await page.setViewportSize({ width: 390, height: 610 })
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  const url = '**/api/client/sessions'
  await page.route(url, async (route) => {
    await wait
    await route.continue()
  })
  await button('语音模式 · 三段式级联').click()
  await button('端到端实时语音').click()
  const started = page.waitForRequest(url)
  const created = page.waitForResponse(url)
  await button('打开麦克风并通话').click()
  await started
  try {
    await page.evaluate(() => window.dispatchEvent(new Event('disable-test-voice')))
    await expect(page.locator('.guest-voice-summary')).toHaveCount(0)
  } finally {
    release()
  }
  expect((await created).ok()).toBeTruthy()
  await expect(button('语音咨询')).toBeEnabled()
  await expect(button('结束咨询')).toBeVisible()
  expect(await page.locator('html').getAttribute('data-mics')).toBeNull()
  expect(sockets).toHaveLength(0)
  expect(errors).toEqual([])
})
