import { randomUUID } from 'node:crypto'
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { Session } from '../shared'

// The real bridge sends every VAD start immediately but serializes ASR finals
// (tests/realtime.test.ts, burst of eight). Replay that wire order while a
// local, deterministic reply is still playing. Delivery and SSE remain real.
async function setup(page: Page, origin: string) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const asr = await page.request.post(api + '/models', {
    data: {
      kind: 'asr',
      name: '本机分段测试',
      provider: 'openai',
      model: 'whisper-fixture',
      baseUrl: new URL('/v1', origin).href,
      active: true,
    },
  })
  expect(asr.status()).toBe(201)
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
    const log = (event: string) => {
      document.body.dataset.playback = (document.body.dataset.playback || '') + event
    }
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        speak: () => log('speak '),
        pause: () => log('pause '),
        resume: () => log('resume '),
        cancel: () => log('cancel '),
      },
    })
  })
  let socket!: WebSocketRoute
  const packet = (type: string, text = '', kind = 'normal', speechId?: string) =>
    socket.send(JSON.stringify({ type, text, kind, speechId, mode: 'semantic' }))
  await page.routeWebSocket(/\/api\/voice\//, (ws) => {
    socket = ws
    packet('ready')
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(prefix + '/studio#voice')
  const created = page.waitForResponse('**' + api + '/sessions')
  await button('开始对话').click()
  const { id }: Session = await (await created).json()
  await expect(button('关闭麦克风')).toBeVisible()
  const path = api + '/sessions/' + id
  const history = page.locator('body')
  const status = page.locator('.v-status')
  const final = async (text: string, kind = 'backchannel') => {
    const receipt = randomUUID()
    const sent = page.waitForResponse(
      (r) => r.url().endsWith(path + '/messages') && r.request().postDataJSON()?.clientMessageId === receipt,
    )
    packet('final', text, kind, receipt)
    expect((await sent).ok()).toBe(true)
    return { text, clientMessageId: receipt }
  }
  const inputs = async () => {
    const { sessions }: { sessions: Session[] } = await (await page.request.get(api + '/state')).json()
    return sessions
      .find((s) => s.id === id)!
      .messages.filter((m) => m.role === 'user')
      .map(({ text, clientMessageId }) => ({ text, clientMessageId }))
  }
  packet('start')
  const first = await final('查物流 SC20260519', 'normal')
  await expect(history).toHaveAttribute('data-playback', 'speak ')
  const interrupts: string[] = []
  page.on('request', (req) => {
    if (req.url().endsWith(path + '/interrupt')) interrupts.push(req.url())
  })
  return { history, status, packet, final, inputs, first, interrupts }
}

test('后续起话先于上一段附和终稿，直到最后一段确认才续播一次，保留每条回执', async ({ page, baseURL }) => {
  const { history, status, packet, final, inputs, first, interrupts } = await setup(page, baseURL!)
  packet('start')
  packet('start')
  await expect(history).toHaveAttribute('data-playback', 'speak pause ')
  const a = await final('嗯嗯')
  await expect(history).toHaveAttribute('data-playback', 'speak pause ')
  await expect(status).toContainText('正在识别语音')
  const b = await final('明白了')
  await expect(history).toHaveAttribute('data-playback', 'speak pause resume ')
  await expect(status).not.toContainText('正在识别语音')
  expect(await inputs()).toEqual([first, a, b])
  expect(interrupts).toHaveLength(0)
})

test('空终稿不解除下一段暂停，下一段普通临时稿即时打断并只提交一次终稿', async ({ page, baseURL }) => {
  const { history, status, packet, final, inputs, first, interrupts } = await setup(page, baseURL!)
  packet('start')
  packet('start')
  packet('final')
  packet('partial', '知道', 'pending')
  await expect(status).toContainText('知道')
  await expect(history).toHaveAttribute('data-playback', 'speak pause ')
  packet('partial', '查订单')
  await expect(history).toHaveAttribute('data-playback', 'speak pause cancel ')
  const next = await final('查订单 SC20260518', 'normal')
  await expect(history).toHaveAttribute('data-playback', 'speak pause cancel speak ')
  expect(await inputs()).toEqual([first, next])
  expect(interrupts).toHaveLength(1)
})

test('新终稿取代暂停期间生成的上一轮回复，不启动旧播报', async ({ page, baseURL }) => {
  const { history, packet, final, inputs, first, interrupts } = await setup(page, baseURL!)
  packet('start')
  packet('start')
  const earlier = await final('查订单 SC20260518', 'normal')
  await expect(page.locator('.caption.assistant')).toHaveCount(2)
  await expect(history).toHaveAttribute('data-playback', 'speak pause cancel ')
  const later = await final('停止', 'stop')
  await expect(page.locator('.caption.assistant')).toHaveCount(3)
  await expect(history).toHaveAttribute('data-playback', 'speak pause cancel speak ')
  expect(await inputs()).toEqual([first, earlier, later])
  expect(interrupts).toHaveLength(1)
})

test('播报中手动打断不关闭正在识别的麦克风，终稿接续原会话且保留文字草稿', async ({ page, baseURL }) => {
  const { history, status, packet, final, inputs, first } = await setup(page, baseURL!)
  const draft = page.getByPlaceholder('也可以输入文字与智能体对话')
  await draft.fill('还没发出的文字')
  packet('start')
  packet('partial', '我想', 'pending')
  await expect(status).toContainText('我想')
  await expect(history).toHaveAttribute('data-playback', 'speak pause ')
  const stop = page.getByRole('button', { name: '打断', exact: true })
  const interrupted = page.waitForResponse('**/sessions/*/interrupt')
  await stop.click()
  await expect(page.getByRole('button', { name: '关闭麦克风' })).toBeVisible({ timeout: 2000 })
  await expect(status).toContainText('我想')
  await expect(history).toHaveAttribute('data-playback', 'speak pause cancel ')
  expect((await interrupted).request().postDataJSON()).toEqual({ turnId: null })
  const next = await final('我想查订单 SC20260518', 'normal')
  await expect(page.locator('.caption.assistant')).toHaveCount(2)
  await expect(draft).toHaveValue('还没发出的文字')
  expect(await inputs()).toEqual([first, next])
})
