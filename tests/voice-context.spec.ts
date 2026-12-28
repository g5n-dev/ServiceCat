import { once } from 'node:events'
import express from 'express'
import { expect, test } from '@playwright/test'
import type { State } from '../shared'
import { buildTurns, turnStatus } from '../turns'
import { newWorkspace } from './commitFixture'

for (const delayed of [false, true]) {
  const mode = delayed ? '语音插话的打断请求迟到' : '手动打断'
  test(mode + '时保留混合轮次，模型续接原话和片段，查单不重跑', async ({ page }) => {
    const { prefix } = await newWorkspace(page)
    const api = prefix + '/api'
    const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
    const question = '耳机保修多久'
    const first = '查订单 SC20260518，' + question
    const fragment = '关于您问的这款耳机，'
    const unverified = '保修期是五年。'
    const followup = '接着把刚才没说完的部分讲完'
    const continuation = '我接着说，'
    const answer = continuation + '耳机保修一年，具体以购买凭证为准。'
    const calls: { role: string; content: string }[][] = []
    let finish!: () => void
    const provider = express().use(express.json())
    provider.post('/v1/chat/completions', (req, res) => {
      calls.push(req.body.messages)
      // Only the safe prefix may stream. A business claim is held until
      // generation finishes and the current publication can be checked.
      const content = calls.length === 1 ? fragment + unverified : answer
      res.type('text/event-stream')
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
      // The first stream stays open until the user interrupts it.
      if (calls.length > 1) finish = () => res.end('data: [DONE]\n\n')
    })
    const server = provider.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw Error('未启动本地模型服务')
      const post = async (path: string, data: unknown) => {
        const response = await page.request.post(api + path, { data })
        expect(response.ok()).toBeTruthy()
        return response.json()
      }
      const model = await post('/models', {
        kind: 'chat',
        provider: 'openai',
        name: '本机对话',
        model: 'local',
        baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
        active: true,
        stream: true,
      })
      const flow = await post('/flows', {
        id: 'voice-context',
        name: '查单与咨询',
        enabled: true,
        nodes: [
          ['order', 'trigger', 'order.query'],
          ['read', 'capability', 'order.query'],
          ['chat', 'trigger', '*'],
          ['reply', 'model', '回答售后问题'],
        ].map(([id, type, value], i) => ({ id, type, value, x: 180 * i, y: 0, label: id })),
        edges: [
          { id: 'a', source: 'order', target: 'read' },
          { id: 'b', source: 'chat', target: 'reply' },
        ],
      })
      await post('/agents', { ...(await state()).agents[0], modelId: model.id, flowId: flow.id })
      // Synthetic final transcripts and a silent microphone. All turn processing,
      // persisted state, SSE and the OpenAI-compatible requests are real.
      await page.addInitScript(() => {
        navigator.mediaDevices.getUserMedia = async () =>
          new AudioContext().createMediaStreamDestination().stream
        Object.defineProperty(window, 'SpeechRecognition', {
          value: class {
            onresult!: (e: unknown) => void
            receive = (e: Event) =>
              this.onresult({
                resultIndex: 0,
                results: [{ 0: { transcript: (e as CustomEvent).detail }, isFinal: true }],
              })
            start() {
              window.addEventListener('words', this.receive)
            }
            abort() {
              window.removeEventListener('words', this.receive)
            }
          },
        })
        const spoken: string[] = []
        Object.defineProperty(window, 'speechSynthesis', {
          value: {
            speak(u: SpeechSynthesisUtterance) {
              spoken.push(u.text)
              document.body.dataset.spoken = JSON.stringify(spoken)
              u.dispatchEvent(new Event('end'))
            },
            cancel() {},
          },
        })
      })
      const speak = (text: string) =>
        page.evaluate((detail) => window.dispatchEvent(new CustomEvent('words', { detail })), text)
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      await page.goto(prefix + '/studio#voice')
      await button('开始对话').click()
      await expect(button('关闭麦克风')).toBeVisible()
      await speak(first)
      const replies = page.locator('.caption.assistant')
      await expect(replies.first()).toContainText(fragment)
      const [pending] = buildTurns(await state())
      expect(pending.responses[0].streaming).toBe(true)
      expect(pending.responses[0].text).toContain(fragment)
      expect(pending.responses[0].text).not.toContain(unverified)
      expect(pending.jobs).toHaveLength(1)
      expect(pending.jobs[0]).toMatchObject({ capabilityId: 'order.query', status: 'completed', attempts: 1 })
      expect(calls[0].slice(1)).toEqual([{ role: 'user', content: question }])
      const endpoint = '**/sessions/*/interrupt'
      const interrupted = page.waitForResponse(endpoint)
      if (delayed) {
        // The spoken final and its interrupt are separate HTTP requests.
        // Deliver the final first, and release the interrupt only after the
        // replacement stream has emitted its first token.
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
          release = resolve
        })
        await page.route(
          endpoint,
          async (route) => {
            await gate
            await route.continue()
          },
          { times: 1 },
        )
        try {
          await speak(followup)
          await expect(replies.nth(1)).toContainText(continuation)
        } finally {
          release()
        }
      } else {
        await button('打断').click()
        await expect(replies.first().getByRole('button', { name: '朗读' })).toBeVisible()
        await speak(followup)
        await expect(replies.nth(1)).toContainText(continuation)
      }
      const result = await interrupted
      expect(result.ok()).toBe(true)
      if (delayed) expect(await result.json()).toMatchObject({ ignored: true })
      const [current] = buildTurns(await state())
      expect(current.input.text).toBe(followup)
      expect(current.input.caseInfo?.interrupted).not.toBe(true)
      expect(current.responses[0].streaming).toBe(true)
      expect(result.request().postDataJSON()).toMatchObject({ turnId: pending.input.id })
      await expect(replies.nth(1)).not.toContainText('保修一年')
      finish()
      await expect(replies.nth(1)).toContainText(answer)
      await expect(replies).toHaveCount(2)
      await expect(page.locator('body')).toHaveAttribute('data-spoken', JSON.stringify([answer]))
      await expect(page.locator('.caption.user').first()).toContainText(first)
      await expect(replies.first()).toContainText(fragment)
      await expect(replies.first()).toContainText('回复片段')
      await expect(replies.last()).not.toContainText('回复片段')
      expect(calls).toHaveLength(2)
      expect(calls[1].find((m) => m.role === 'system')?.content).toContain('被打断')
      const history = calls[1].filter((m) => m.role !== 'system')
      expect(history.find((m) => m.role === 'user')?.content).toContain(question)
      expect(history.find((m) => m.role === 'assistant')?.content).toContain(fragment)
      expect(history.every((m) => !m.content.includes(unverified))).toBe(true)
      expect(history.at(-1)?.content).toContain(followup)
      const final = await state()
      const turns = buildTurns(final)
      expect(turns).toHaveLength(2)
      const [next, original] = turns
      expect(next.input.text).toBe(followup)
      expect(next.session.id).toBe(pending.session.id)
      expect(original.input).toMatchObject({
        id: pending.input.id,
        text: first,
        caseInfo: { interrupted: true },
      })
      expect(turnStatus(original)).toBe('已打断')
      expect(original.responses).toHaveLength(1)
      expect(original.responses[0]).toMatchObject({
        id: pending.responses[0].id,
        turnId: pending.input.id,
        text: pending.responses[0].text,
        streaming: false,
        interrupted: true,
      })
      expect(original.responses[0].card).toBeTruthy()
      expect(original.events.filter((e) => e.type === 'runtime.interrupted')).toHaveLength(1)
      expect(original.events.some((e) => e.type === 'model.completed')).toBe(false)
      expect(next.events.filter((e) => e.type === 'model.completed')).toHaveLength(1)
      expect(next.events.some((e) => e.type === 'runtime.interrupted')).toBe(false)
      expect(final.tasks).toHaveLength(1)
      expect(final.tasks[0]).toMatchObject({ id: pending.jobs[0].id, attempts: 1, status: 'completed' })
      const knowledge = pending.intents.find((i) => i.type === 'knowledge.query')!
      expect(original.intents.find((i) => i.id === knowledge.id)).toMatchObject({
        type: 'knowledge.query',
        status: 'interrupted',
      })
      expect(original.intents.find((i) => i.id === pending.jobs[0].intentId)).toMatchObject({
        type: 'order.query',
        status: 'completed',
      })
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
}
