import { randomUUID } from 'node:crypto'
import { expect, test, type WebSocketRoute } from '@playwright/test'
import type { Session } from '../shared'
import { newWorkspace } from './commitFixture'

// Silent microphone and deterministic transcripts. Delay one real HTTP preview
// until after its final and the next preview have both been accepted.
for (const guest of [false, true])
  for (const bridge of [true, false])
    test(
      (guest ? '访客' : '工作台') + (bridge ? '语音桥' : '浏览器识别') + '的迟到临时稿不覆盖下一段',
      async ({ page, baseURL }) => {
        const { prefix } = await newWorkspace(page)
        const api = prefix + '/api'
        const sessions = api + (guest ? '/client' : '') + '/sessions'
        let socket!: WebSocketRoute
        if (bridge) {
          const model = await page.request.post(api + '/models', {
            data: {
              kind: 'asr',
              provider: 'openai',
              name: '本机语音测试',
              model: 'test',
              baseUrl: baseURL + '/v1',
              active: true,
            },
          })
          expect(model.status()).toBe(201)
          await page.routeWebSocket(/\/voice\//, (ws) => {
            socket = ws
            ws.send(JSON.stringify({ type: 'ready', mode: 'semantic' }))
          })
        }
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
          Object.defineProperty(window, 'speechSynthesis', {
            value: { speak() {}, cancel() {}, pause() {}, resume() {} },
          })
          Object.defineProperty(window, 'SpeechRecognition', {
            value: class {
              onresult!: (v: unknown) => void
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
        })
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        await page.goto(prefix + (guest ? '/chat' : '/studio#voice'))
        if (guest) await button('以访客身份咨询').click()
        const created = page.waitForResponse('**' + sessions)
        await button(guest ? '语音咨询' : '开始对话').click()
        const { id }: Session = await (await created).json()
        const mute = button(guest ? '静音' : '关闭麦克风')
        await expect(mute).toBeVisible()
        const transcript = async (speechId: string, text: string, isFinal = false) => {
          if (bridge) {
            if (!isFinal) socket.send(JSON.stringify({ type: 'start', mode: 'semantic' }))
            socket.send(
              JSON.stringify({
                type: isFinal ? 'final' : 'partial',
                mode: 'semantic',
                kind: 'normal',
                text,
                speechId,
              }),
            )
          } else {
            await page.evaluate((detail) => window.dispatchEvent(new CustomEvent('transcript', { detail })), {
              transcript: text,
              isFinal,
            })
          }
        }
        const path = '**' + sessions + '/' + id
        const partial = path + '/partial'
        const draft = async () => {
          const { sessions }: { sessions: Session[] } = await (await page.request.get(api + '/state')).json()
          return sessions.find((s) => s.id === id)!.intents.at(-1)
        }
        const a = randomUUID(),
          b = randomUUID()
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
          release = resolve
        })
        await page.route(
          partial,
          async (route) => {
            await gate
            await route.continue()
          },
          { times: 1 },
        )
        try {
          const delayed = page.waitForRequest(partial)
          await transcript(a, '取消订单')
          const first = (await delayed).postDataJSON()
          const sent = page.waitForResponse(path + '/messages')
          await transcript(a, '查询订单 SC20260519', true)
          const final = await sent
          expect(final.ok()).toBeTruthy()
          expect(first.speechId).toBe(final.request().postDataJSON().clientMessageId)
          if (bridge) expect(first.speechId).toBe(a)
          const accepted = page.waitForResponse(partial)
          await transcript(b, '查询物流 SC20260518')
          const second = (await accepted).request().postDataJSON()
          expect(second.speechId).toBeTruthy()
          expect(second.speechId).not.toBe(first.speechId)
          if (bridge) expect(second.speechId).toBe(b)
          const before = await draft()
          expect(before?.status).toBe('provisional')
          const stale = page.waitForResponse(partial)
          release()
          expect(await (await stale).json()).toEqual({ ok: true, ignored: true })
          expect(await draft()).toEqual(before)
          const cleared = page.waitForResponse(partial)
          if (bridge) await transcript(b, '', true)
          else await mute.click()
          expect((await cleared).request().postDataJSON()).toMatchObject({
            text: '',
            speechId: second.speechId,
          })
          expect((await draft())?.status).not.toBe('provisional')
        } finally {
          release()
        }
      },
    )
