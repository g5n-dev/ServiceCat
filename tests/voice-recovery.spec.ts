import { once } from 'node:events'
import { createServer } from 'node:http'
import { test, expect, type Page, type WebSocketRoute } from '@playwright/test'
import type { State } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const draft = (page: Page) => page.locator('.voice-footer form input')
const emit = (page: Page, name: string) =>
  page.evaluate((name) => window.dispatchEvent(new Event(name)), name)

// A real silent MediaStream enters Web Audio. No physical device, OS synthesis
// or browser speech service is used. Dispose of each synthetic source on stop.
async function silentInput(page: Page, prompt = false) {
  await page.addInitScript((prompt) => {
    let attempts = 0,
      stopped = 0
    navigator.mediaDevices.getUserMedia = async () => {
      const n = ++attempts
      document.body.dataset.attempt = String(n)
      if (prompt && n === 1)
        await new Promise<void>((resolve) =>
          window.addEventListener('allow', () => resolve(), { once: true }),
        )
      if (prompt && n === 2) throw new DOMException('fixture', 'NotAllowedError')
      const source = new AudioContext()
      const dest = source.createMediaStreamDestination()
      const track = dest.stream.getAudioTracks()[0]
      const stop = track.stop.bind(track)
      track.stop = () => {
        if (track.readyState === 'ended') return
        stop()
        document.body.dataset.stopped = String(++stopped)
        void source.close()
      }
      return dest.stream
    }
    Object.defineProperty(window, 'SpeechRecognition', {
      value: class {
        onresult!: (result: unknown) => void
        onerror!: (error: { error: string }) => void
        result = () =>
          this.onresult({
            resultIndex: 0,
            results: [{ 0: { transcript: '查订单 SC20260519' }, isFinal: true }],
          })
        fail = () => this.onerror({ error: 'network' })
        start() {
          window.addEventListener('transcript', this.result)
          window.addEventListener('offline-asr', this.fail)
        }
        abort() {
          window.removeEventListener('transcript', this.result)
          window.removeEventListener('offline-asr', this.fail)
        }
      },
    })
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        speak() {
          throw Error('Unexpected synthesis')
        },
        cancel() {},
      },
    })
  }, prompt)
}

test('慢建连只发起一次，取消迟到授权、拒绝后重试、语音和文字草稿并存、切页释放', async ({ page }) => {
  await silentInput(page, true)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let creates = 0
  await page.route('**/api/sessions', async (route) => {
    creates++
    await gate
    await route.continue()
  })
  await page.goto('/studio#voice')
  await button(page, '关闭自动朗读').click()
  const body = page.locator('body')
  try {
    await button(page, '开始对话').dblclick()
    await expect(button(page, '正在连接会话')).toBeDisabled()
    await expect.poll(() => creates).toBe(1)
  } finally {
    release()
  }
  await expect(page.locator('.v-status')).toContainText('等待麦克风权限')
  await expect(body).toHaveAttribute('data-attempt', '1')
  await button(page, '取消开启麦克风').click()
  await emit(page, 'allow')
  await expect(body).toHaveAttribute('data-stopped', '1')
  await button(page, '打开麦克风').click()
  await expect(page.getByRole('alert')).toContainText('麦克风权限被拒绝')
  await button(page, '重试').click()
  await expect(button(page, '关闭麦克风')).toBeVisible()
  await draft(page).fill('还没有写完的文字')
  await emit(page, 'transcript')
  await expect(page.locator('.caption.assistant')).toContainText('已发货')
  await expect(draft(page)).toHaveValue('还没有写完的文字')
  await emit(page, 'offline-asr')
  await expect(page.getByRole('alert')).toContainText('网络异常')
  await expect(body).toHaveAttribute('data-stopped', '2')
  await button(page, '发送文字').click()
  await expect(page.locator('.caption.user').last()).toContainText('还没有写完的文字')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await button(page, '打开麦克风').click()
  await expect(button(page, '关闭麦克风')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await button(page, '查看链路').click()
  await expect(body).toHaveAttribute('data-stopped', '3')
  await page.goBack()
  await expect(button(page, '打开麦克风')).toBeVisible()
  await expect(body).toHaveAttribute('data-attempt', '4')
  await expect(page.locator('.caption.user')).toHaveCount(2)
  expect(creates).toBe(1)
  await button(page, '结束通话').click()
})

test('浏览器一直不回应授权时退出等待，迟到授权不抢占文字会话', async ({ page }) => {
  await silentInput(page, true)
  await page.clock.install()
  await page.goto('/studio#voice')
  await button(page, '关闭自动朗读').click()
  await button(page, '开始对话').click()
  await expect(page.locator('body')).toHaveAttribute('data-attempt', '1')
  await page.clock.fastForward(45001)
  await expect(page.getByRole('alert')).toContainText('麦克风开启超时')
  await draft(page).fill('你好')
  await button(page, '发送文字').click()
  await emit(page, 'allow')
  await expect(page.locator('body')).toHaveAttribute('data-stopped', '1')
  await expect(page.locator('.caption.user')).toHaveCount(1)
  await expect(button(page, '打开麦克风')).toBeVisible()
  await button(page, '结束通话').click()
})

test('已提交但响应丢失，重试复用会话和消息编号，新输入重新分配', async ({ page, request }) => {
  await silentInput(page)
  const created: string[] = [],
    submitted: string[] = []
  for (const [suffix, field, seen] of [
    ['sessions', 'clientSessionId', created],
    ['sessions/*/messages', 'clientMessageId', submitted],
  ] as const) {
    await page.route('**/api/' + suffix, async (route) => {
      seen.push(route.request().postDataJSON()[field])
      // Let the server commit before losing the first response.
      const response = await route.fetch()
      expect(response.ok()).toBeTruthy()
      if (seen.length === 1) await route.abort('failed')
      else await route.fulfill({ response })
    })
  }
  await page.goto('/studio#voice')
  await button(page, '关闭自动朗读').click()
  const send = button(page, '发送文字')
  await draft(page).fill('查订单 SC20260519')
  await send.click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(draft(page)).toHaveValue('查订单 SC20260519')
  await send.click()
  await expect(page.locator('.caption.user')).toHaveCount(1)
  await expect(draft(page)).toHaveValue('查订单 SC20260519')
  await send.click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(draft(page)).toHaveValue('')
  await draft(page).fill('再查一下订单 SC20260518')
  await send.click()
  await expect(page.locator('.caption.user')).toHaveCount(2)
  expect(created[0]).toBeTruthy()
  expect(created).toEqual([created[0], created[0]])
  expect(submitted[0]).toBeTruthy()
  expect(submitted).toEqual([submitted[0], submitted[0], expect.any(String)])
  expect(submitted[2]).not.toEqual(submitted[0])
  const state: State = await (await request.get('/api/state')).json()
  expect(
    state.sessions.filter((s) => s.messages.some((m) => m.clientMessageId === submitted[0])),
  ).toHaveLength(1)
  await button(page, '结束通话').click()
})

test('真实网关收到转写取消，识别故障后重试，连接中止与迟到字幕不污染后续对话', async ({ page, request }) => {
  const closed: number[] = []
  let calls = 0
  const server = createServer((req, res) => {
    const n = ++calls
    req.resume()
    if (n === 1 || n === 4) {
      res.on('close', () => {
        if (!res.writableEnded) closed.push(n)
      })
      return
    }
    if (n === 2) return res.writeHead(503).end()
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ text: '查订单 SC20260519' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('无法启动模拟转写服务')
  const state: State = await (await request.get('/api/state')).json()
  const previous = state.models.find((m) => m.kind === 'asr' && m.active)
  let id = ''
  try {
    const saved = await request.post('/api/models', {
      data: {
        kind: 'asr',
        provider: 'openai',
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
        model: 'whisper-fixture',
        name: '识别恢复测试',
        active: true,
      },
    })
    expect(saved.ok()).toBeTruthy()
    id = (await saved.json()).id
    await silentInput(page)
    const sockets: WebSocketRoute[] = []
    let disconnected = 0
    await page.routeWebSocket(/\/api\/voice\//, (ws) => {
      sockets.push(ws)
      ws.onClose(() => disconnected++)
    })
    await page.goto('/studio#voice')
    await button(page, '关闭自动朗读').click()
    const upload = () =>
      page
        .locator('.voice-samples input[type=file]')
        .setInputFiles({ name: 'sample.wav', mimeType: 'audio/wav', buffer: Buffer.alloc(640) })
    await upload()
    await expect.poll(() => calls).toBe(1)
    await button(page, '打断').click()
    await expect.poll(() => closed).toEqual([1])
    await expect(draft(page)).toBeEnabled()
    await upload()
    await expect(page.getByRole('alert')).toBeVisible()
    await upload()
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(page.locator('.caption.assistant')).toContainText('已发货')
    await button(page, '打开麦克风').click()
    await expect.poll(() => sockets.length).toBe(1)
    await expect(page.locator('.v-status')).toContainText('正在连接语音服务')
    await button(page, '取消开启麦克风').click()
    await expect.poll(() => disconnected).toBe(1)
    await button(page, '打开麦克风').click()
    await expect.poll(() => sockets.length).toBe(2)
    sockets[1].send(JSON.stringify({ type: 'ready' }))
    await expect(button(page, '关闭麦克风')).toBeVisible()
    sockets[1].send(JSON.stringify({ type: 'start' }))
    sockets[1].send(JSON.stringify({ type: 'partial', text: '取消订单' }))
    await expect(page.locator('.v-status')).toContainText('取消订单')
    await sockets[1].close()
    await expect(page.getByRole('alert')).toContainText('实时语音服务已断开')
    await expect(page.locator('.v-status')).not.toContainText('取消订单')
    await button(page, '重试').click()
    await expect.poll(() => sockets.length).toBe(3)
    sockets[2].send(JSON.stringify({ type: 'ready' }))
    await expect(button(page, '关闭麦克风')).toBeVisible()
    sockets[2].send(JSON.stringify({ type: 'start' }))
    await expect(page.locator('.v-status')).toContainText('正在识别语音')
    await draft(page).fill('你好')
    await button(page, '发送文字').click()
    await expect.poll(() => disconnected).toBeGreaterThanOrEqual(2)
    await expect(page.locator('.caption.user')).toHaveCount(2)
    await expect(page.locator('.caption.user').last()).toContainText('你好')
    await upload()
    await expect.poll(() => calls).toBe(4)
    await button(page, '查看链路').click()
    await expect.poll(() => closed).toEqual([1, 4])
    await page.goBack()
    await expect(draft(page)).toBeEnabled()
    await expect(page.locator('.caption.user')).toHaveCount(2)
    await button(page, '结束通话').click()
  } finally {
    server.closeAllConnections()
    server.close()
    if (id) await request.delete('/api/models/' + id)
    if (previous) await request.post('/api/models/' + previous.id + '/activate', { data: {} })
  }
})
