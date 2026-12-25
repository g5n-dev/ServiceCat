import { randomUUID } from 'node:crypto'
import { expect, test, type WebSocketRoute } from '@playwright/test'
import { defaultInterruption } from '../speech'
import type { Session } from '../shared'

test('访客关闭打断后逐轮提交终稿，慢请求与合成播报不能跳过语音回执', async ({ page, request, baseURL }) => {
  const password = randomUUID()
  const slug = 'voice-order-' + password.slice(0, 8)
  const tenant = '/t/' + slug
  const root = tenant + '/api'
  const post = async (path: string, data: object) =>
    expect((await request.post(path, { data })).ok(), path).toBeTruthy()
  await post('/api/tenants', { slug, password, name: '语音顺序验收' })
  await post(root + '/auth/login', { name: 'admin', password })
  await post(root + '/interruption', { ...defaultInterruption, mode: 'off' })
  await post(root + '/models', {
    kind: 'asr',
    provider: 'openai',
    baseUrl: baseURL + '/v1',
    model: 'whisper-fixture',
    name: '终稿回执测试',
    active: true,
  })

  // Substitute a silent input and deterministic ASR/TTS events. Requests,
  // the customer portal, conversation turns, SSE and persistence are real.
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext()
      const stream = context.createMediaStreamDestination().stream
      const track = stream.getAudioTracks()[0]
      const stop = track.stop.bind(track)
      track.stop = () => {
        stop()
        void context.close()
      }
      return stream
    }
    let count = 0
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        speak(message: SpeechSynthesisUtterance) {
          document.body.dataset.reading = String(++count)
          window.addEventListener('finish-reading', () => message.dispatchEvent(new Event('end')), {
            once: true,
          })
        },
        cancel() {
          delete document.body.dataset.reading
        },
      },
    })
  })
  let socket!: WebSocketRoute
  await page.routeWebSocket(/\/api\/client\/voice\//, (ws) => {
    socket = ws
    ws.send(JSON.stringify({ type: 'ready', mode: 'off' }))
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(tenant + '/chat')
  await button('以访客身份咨询').click()
  const created = page.waitForResponse('**/api/client/sessions')
  await button('语音咨询').click()
  const { id }: Session = await (await created).json()
  await expect(button('静音')).toBeVisible()
  const utterances = [
    '你好',
    '第一句查询订单 SC20260519',
    '第二句查询订单 SC20260518',
    '第三句查询物流 SC20260519',
    '静音后不应提交',
  ].map((text) => ({ text, clientMessageId: randomUUID() }))
  const scores = utterances.map((_, i) => ({ confidence: (92 - i) / 100 }))
  const final = (index: number) => {
    const { text, clientMessageId } = utterances[index]
    socket.send(
      JSON.stringify({
        type: 'final',
        mode: 'off',
        kind: 'normal',
        text,
        speechId: clientMessageId,
        recognition: scores[index],
      }),
    )
  }
  const finish = () => page.evaluate(() => window.dispatchEvent(new Event('finish-reading')))
  const playback = async (n: number) =>
    expect(page.locator('body')).toHaveAttribute('data-reading', String(n))
  const sent: typeof utterances = []
  const evidence: unknown[] = []
  let release!: () => void
  const slow = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/client/sessions/' + id + '/messages', async (route) => {
    const { text, clientMessageId, recognition } = route.request().postDataJSON()
    evidence.push(recognition)
    sent.push({ text, clientMessageId })
    if (sent.length === 2) await slow
    await route.continue()
  })
  final(0)
  await playback(1)
  try {
    final(1)
    final(2)
    await finish()
    await expect.poll(() => sent.length).toBe(2)
    expect(sent).toEqual(utterances.slice(0, 2))
    final(3)
    // A following partial acknowledges that the browser has processed all
    // preceding final events while the first network request is still held.
    socket.send(JSON.stringify({ type: 'partial', mode: 'off', text: '下一句临时字幕' }))
    await expect(page.locator('.voice-call')).toContainText('下一句临时字幕')
    expect(sent).toEqual(utterances.slice(0, 2))
  } finally {
    release()
  }
  for (const n of [2, 3, 4]) {
    await playback(n)
    expect(sent).toEqual(utterances.slice(0, n))
    expect(evidence).toEqual(scores.slice(0, n))
    if (n !== 4) await finish()
  }
  final(4)
  socket.send(JSON.stringify({ type: 'partial', mode: 'off', text: '准备静音' }))
  await expect(page.locator('.voice-call')).toContainText('准备静音')
  await button('静音').click()
  await button('返回文字').click()
  await page.reload()
  await expect(page.locator('.portal-turn.user p')).toHaveText(utterances.slice(0, 4).map((x) => x.text))
  const { sessions }: { sessions: Session[] } = await (await request.get(root + '/state')).json()
  const users = sessions.find((s) => s.id === id)!.messages.filter((m) => m.role === 'user')
  expect(users.map(({ text, clientMessageId }) => ({ text, clientMessageId }))).toEqual(
    utterances.slice(0, 4),
  )
})
