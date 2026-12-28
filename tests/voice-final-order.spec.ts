import { randomUUID } from 'node:crypto'
import { test, expect, type Page, type WebSocketRoute } from '@playwright/test'
import type { State } from '../shared'
import { defaultInterruption } from '../speech'
import { buildTurns } from '../turns'
import { newWorkspace } from './commitFixture'

function gate() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, wait }
}

// Drive only the speech bridge and a silent microphone. The session, HTTP
// deliveries, SSE, approval state and review history use the local service.
async function setup(page: Page, baseURL: string, guest = false) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const mode = guest ? 'immediate' : 'semantic'
  const save = await page.request.post(api + '/interruption', { data: { ...defaultInterruption, mode } })
  expect(save.ok()).toBeTruthy()
  const model = await page.request.post(api + '/models', {
    data: {
      kind: 'asr',
      provider: 'openai',
      model: 'whisper-fixture',
      name: '终稿顺序验收',
      active: true,
      baseUrl: baseURL + '/v1',
    },
  })
  expect(model.status()).toBe(201)
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      // A high-rate device must not leak its native rate to the Rust gate.
      const context = new AudioContext({ sampleRate: 88200 })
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
      value: {
        speak(message: SpeechSynthesisUtterance) {
          document.body.dataset.spoken = (document.body.dataset.spoken || '') + message.text
          message.dispatchEvent(new Event('end'))
        },
        pause() {},
        resume() {},
        cancel() {},
      },
    })
  })
  let socket!: WebSocketRoute
  const packet = (type: string, text = '', speechId = randomUUID()) =>
    socket.send(JSON.stringify({ type, mode, text, speechId, kind: 'normal' }))
  await page.routeWebSocket(/\/api\/(client\/)?voice\//, (ws) => {
    socket = ws
    packet('ready')
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const sessions = api + (guest ? '/client' : '') + '/sessions'
  await page.goto(prefix + (guest ? '/chat' : '/studio#voice'))
  if (guest) await button('以访客身份咨询').click()
  const created = page.waitForResponse('**' + sessions)
  await button(guest ? '语音咨询' : '开始对话').click()
  const { id } = await (await created).json()
  await expect(button(guest ? '静音' : '关闭麦克风')).toBeVisible()
  expect(new URL(socket.url()).searchParams.get('rate')).toBe('48000')
  const path = sessions + '/' + id + '/messages'
  const sent: { text: string; clientMessageId: string }[] = []
  page.on('request', (r) => {
    if (!r.url().endsWith(path)) return
    const { text, clientMessageId } = r.postDataJSON()
    sent.push({ text, clientMessageId })
  })
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const final = (text: string) => {
    const clientMessageId = randomUUID()
    packet('start')
    packet('final', text, clientMessageId)
    return { text, clientMessageId }
  }
  // The visible interim is a receipt that both preceding finals reached the
  // hook. It must stay local while the first delivery is still outstanding.
  const interim = async () => {
    const id = randomUUID()
    packet('start')
    packet('partial', '下一段还在识别', id)
    await expect(page.locator(guest ? '.voice-call' : '.v-status')).toContainText('下一段还在识别')
    packet('final', '', id)
  }
  return { button, final, interim, sent, state, path, packet }
}

for (const guest of [false, true])
  test(
    (guest ? '访客立即打断' : '工作台语义打断') + '下撤回不能抢先送达，SSE 回执可先于 HTTP 放行下一段',
    async ({ page, baseURL }) => {
      const { button, final, interim, sent, state, path } = await setup(page, baseURL!, guest)
      const allowCommit = gate(),
        loseResponse = gate()
      const draft = page.locator('.voice-footer form input')
      if (!guest) await draft.fill('保留文字草稿')
      await page.route(
        '**' + path,
        async (route) => {
          await allowCommit.wait
          await route.fetch()
          await loseResponse.wait
          await route.abort('failed')
        },
        { times: 1 },
      )
      try {
        const first = final('取消订单 SC20260518')
        await expect.poll(() => sent).toEqual([first])
        const second = final('不要取消订单 SC20260518')
        await interim()
        expect(sent).toEqual([first])
        expect((await state()).sessions[0].intents).toHaveLength(0)
        const secondResponse = page.waitForResponse('**' + path)
        allowCommit.open()
        await expect.poll(() => sent).toEqual([first, second])
        expect((await secondResponse).ok()).toBeTruthy()
        await expect(page.locator('body')).toHaveAttribute('data-spoken', /已撤回/)
        await expect(page.locator('body')).not.toHaveAttribute('data-spoken', /需人工审批/)
        const failed = page.waitForEvent('requestfailed', (request) => request.url().endsWith(path))
        loseResponse.open()
        await failed
        if (guest) await button('返回文字').click()
        else await expect(draft).toHaveValue('保留文字草稿')
        await expect(page.locator(guest ? '.portal-turn.user p' : '.caption.user p')).toHaveText([
          first.text,
          second.text,
        ])
        await expect(page.getByRole('alert')).toHaveCount(0)
        const saved = await state()
        expect(saved.tasks).toMatchObject([
          {
            status: 'cancelled',
            capabilityId: 'order.cancel',
            attempts: 0,
            input: { orderId: 'SC20260518' },
          },
        ])
        expect(saved.orders?.find((order) => order.id === 'SC20260518')?.status).toBe('未发货')
        const turns = buildTurns(saved).reverse()
        expect(turns.map((t) => t.input)).toMatchObject([first, second])
        expect(turns[0].jobs.map((job) => job.id)).toEqual([saved.tasks[0].id])
        expect(turns[1].jobs).toHaveLength(0)
      } finally {
        allowCommit.open()
        loseResponse.open()
      }
    },
  )

test('首条文字创建会话时等待提交回执，再开放麦克风入口', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const release = gate()
  const path = '**' + prefix + '/api/sessions/*/messages'
  await page.route(
    path,
    async (route) => {
      await release.wait
      await route.continue()
    },
    { times: 1 },
  )
  await page.goto(prefix + '/studio#voice')
  await page.getByRole('button', { name: '关闭自动朗读' }).click()
  const pending = page.waitForRequest(path)
  await page.locator('.voice-footer form input').fill('不要')
  await page.getByRole('button', { name: '发送文字' }).click()
  const microphone = page.getByRole('button', { name: '打开麦克风' })
  try {
    await pending
    await expect(microphone).toBeDisabled()
    release.open()
    await expect(page.locator('.caption.user p')).toHaveText('不要')
    await expect(microphone).toBeEnabled()
  } finally {
    release.open()
  }
})

for (const textFirst of [true, false])
  test(
    (textFirst ? '文字后接语音' : '语音后接文字') + '时先确认否定，迟到的 HTTP 失败不会覆盖新草稿',
    async ({ page, baseURL }) => {
      const { button, final, interim, sent, state, path } = await setup(page, baseURL!)
      const commit = gate(),
        loseResponse = gate()
      const input = page.locator('.voice-footer form input')
      const send = button('发送文字')
      const action = '取消订单 SC20260518'
      await page.route(
        '**' + path,
        async (route) => {
          await commit.wait
          await route.fetch()
          await loseResponse.wait
          await route.abort('failed')
        },
        { times: 1 },
      )
      try {
        await input.fill(textFirst ? '不要' : action)
        if (textFirst) await send.click()
        else final('不要')
        await expect.poll(() => sent.map((m) => m.text)).toEqual(['不要'])
        if (textFirst) {
          final(action)
          await interim()
        } else await expect(send).toBeDisabled()
        expect(sent.map((m) => m.text)).toEqual(['不要'])
        expect((await state()).tasks).toHaveLength(0)
        commit.open()
        if (!textFirst) {
          await expect(send).toBeEnabled()
          await expect(input).toHaveValue(action)
          await send.click()
        }
        await expect(page.locator('.caption.assistant').last()).toContainText('未发起新操作')
        await expect(page.locator('.caption.user p')).toHaveText(['不要', action])
        await expect(input).toHaveValue('')
        await input.fill('还在编辑的内容')
        const failed = page.waitForEvent('requestfailed', (r) => r.url().endsWith(path))
        loseResponse.open()
        await failed
        await expect(input).toHaveValue('还在编辑的内容')
        await expect(page.getByRole('alert')).toHaveCount(0)
        expect((await state()).tasks).toHaveLength(0)
        expect(sent.map((m) => m.text)).toEqual(['不要', action])
      } finally {
        commit.open()
        loseResponse.open()
      }
    },
  )

for (const exit of ['网络失败', '静音', '离开会话'])
  test('语音首段未送达时' + exit + '，后续终稿不会单独触发写操作', async ({ page, baseURL }) => {
    const { button, final, interim, sent, state, path } = await setup(page, baseURL!)
    const release = gate()
    await page.route(
      '**' + path,
      async (route) => {
        await release.wait
        if (exit === '网络失败') await route.abort('failed')
        else await route.continue()
      },
      { times: 1 },
    )
    try {
      const first = final('查询订单 SC20260518')
      await expect.poll(() => sent).toEqual([first])
      final('取消订单 SC20260518')
      await interim()
      if (exit === '网络失败') {
        release.open()
        await expect(page.getByRole('alert')).toContainText('连接中断')
        await expect(button('打开麦克风')).toBeVisible()
        await expect(page.locator('.voice-footer form input')).toHaveValue(first.text)
      } else {
        if (exit === '静音') {
          await button('关闭麦克风').click()
          await expect(button('打开麦克风')).toBeVisible()
        } else {
          await button('查看链路').click()
          await expect(page.locator('.voice-page')).toHaveCount(0)
        }
        const received = page.waitForResponse('**' + path)
        release.open()
        expect((await received).ok()).toBeTruthy()
        if (exit === '静音') await expect(page.locator('.caption.assistant')).toContainText('未发货')
      }
      expect((await state()).tasks.filter((j) => j.capabilityId === 'order.cancel')).toHaveLength(0)
      expect(sent).toEqual([first])
    } finally {
      release.open()
    }
  })

test('终稿提交超时撤回临时意图，重试仅发送原回执，不附带排队的后续操作', async ({ page, baseURL }) => {
  await page.clock.install()
  const { button, final, interim, sent, state, path, packet } = await setup(page, baseURL!)
  const first = { text: '查订单 SC20260518', clientMessageId: randomUUID() }
  const release = gate()
  await page.route(
    '**' + path,
    async (route) => {
      await release.wait
      await route.abort('failed')
    },
    { times: 1 },
  )
  try {
    const partial = '**' + path.replace(/messages$/, 'partial')
    const saved = page.waitForResponse(partial)
    packet('start')
    packet('partial', first.text, first.clientMessageId)
    expect((await saved).ok()).toBeTruthy()
    expect((await state()).sessions[0].intents.at(-1)?.status).toBe('provisional')
    packet('final', first.text, first.clientMessageId)
    await expect.poll(() => sent).toEqual([first])
    final('取消订单 SC20260518')
    await interim()
    const withdrawn = page.waitForResponse(partial)
    await page.clock.fastForward(20_001)
    await expect(page.getByRole('alert')).toContainText('连接超时')
    const cleared = await withdrawn
    expect(cleared.request().postDataJSON()).toMatchObject({ speechId: first.clientMessageId, text: '' })
    expect((await state()).sessions[0].intents.at(-1)?.status).toBe('cancelled')
    release.open()
    await button('发送文字').click()
    await expect(page.locator('.caption.assistant')).toContainText('未发货')
    expect(sent).toEqual([first, first])
    expect((await state()).tasks).toMatchObject([{ capabilityId: 'order.query', status: 'completed' }])
  } finally {
    release.open()
  }
})

for (const guest of [false, true])
  test(
    (guest ? '访客' : '工作台') + '遇到分段的英文否定先澄清，明确改口后只审批指定订单',
    async ({ page, baseURL }) => {
      const { final, sent, state, path } = await setup(page, baseURL!, guest)
      const first = final('Don’t.')
      const second = final('cancel order SC20260518')
      await expect.poll(() => sent).toEqual([first, second])
      await expect(page.locator('body')).toHaveAttribute('data-spoken', /上一段听到了否定词/)
      const original = await state()
      const s = original.sessions.find((s) => path.endsWith('/' + s.id + '/messages'))!
      const words = s.messages.filter((m) => m.role === 'user')
      expect(words).toMatchObject([first, second])
      expect(s.messages.find((m) => m.turnId === words[1].id && m.role === 'assistant')?.text).toContain(
        '本次未发起新操作',
      )
      expect(original.tasks).toEqual([])
      expect(original.events.some((e) => e.type === 'execution.dispatched')).toBe(false)
      const replacement = final(
        guest
          ? '不要refund SC20260518, please cancel order SC20260519'
          : "Don't refund SC20260518, please cancel order SC20260519",
      )
      await expect.poll(() => sent).toEqual([first, second, replacement])
      await expect.poll(async () => (await state()).tasks.length).toBe(1)
      const reviewed = await state()
      expect(reviewed.tasks).toMatchObject([
        {
          capabilityId: 'order.cancel',
          status: 'waiting_approval',
          attempts: 0,
          input: { orderId: 'SC20260519' },
        },
      ])
      expect(reviewed.orders).toEqual(original.orders)
      expect(reviewed.events.some((e) => e.type === 'execution.dispatched')).toBe(false)
    },
  )
