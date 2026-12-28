import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { Session, State } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const clientSessions = async (page: Page): Promise<Session[]> =>
  (await (await page.request.get('/api/client/state')).json()).sessions

async function guestLogin(page: Page) {
  await page.goto('/chat')
  await button(page, '以访客身份咨询').click()
  await expect(page.getByLabel('输入消息')).toBeVisible()
}

test('客户用账户登录、结束后开启新咨询，重新登录可看历史，停用后两个窗口同步退出', async ({
  page,
  context,
}) => {
  const name = '咨询客户' + randomUUID().slice(0, 8)
  const password = randomUUID()
  await page.goto('/studio#settings')
  await button(page, '新建账户').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('账户名').fill(name)
  await dialog.getByLabel('角色').selectOption('customer')
  await dialog.getByLabel('新密码').fill(password)
  await dialog.getByLabel('确认密码').fill(password)
  await button(page, '确认新建账户').click()
  const account = page.locator('.ad-account').filter({ hasText: name })
  await expect(account).toContainText('已启用')
  const client = await context.newPage()
  const login = async (secret: string) => {
    await client.getByLabel('账户名', { exact: true }).fill(name)
    await client.getByLabel('密码', { exact: true }).fill(secret)
    await button(client, '登录').click()
  }
  await client.goto('/chat')
  await login(password)
  const first = '帮我查一下昨天的订单'
  await button(client, first).click()
  await expect(client.locator('.portal-turn.assistant')).toBeVisible()
  await button(client, '结束咨询').click()
  const field = client.getByLabel('输入消息')
  await expect(field).toHaveAttribute('placeholder', /已结束/)
  const second = '请查询物流 SC20260519'
  await field.fill(second)
  await button(client, '发送').click()
  await expect(client.locator('.portal-turn.user p')).toHaveText([second])
  await expect(client.locator('.portal-turn.assistant')).toContainText('顺丰')
  await button(client, '结束咨询').click()
  await expect(field).toHaveAttribute('placeholder', /已结束/)
  const sessions = await clientSessions(client)
  expect(sessions).toHaveLength(2)
  expect(sessions.every((s) => s.status === 'ended')).toBe(true)
  await button(client, '退出').click()
  await login(password)
  await button(client, '咨询记录').click()
  await expect(client.locator('.portal-history')).toHaveCount(2)
  await client.getByRole('dialog').getByText(first).click()
  await expect(client.locator('.portal-turn.user p')).toHaveText([first])
  const other = await context.newPage()
  await other.goto('/chat')
  await expect(other.locator('.portal')).toBeVisible()
  await account.getByRole('button', { name: '停用' }).click()
  await button(page, '确认停用账户').click()
  await expect(account).toContainText('已停用')
  for (const tab of [client, other]) {
    await expect(tab.getByRole('heading', { name: '登录在线客服' })).toBeVisible()
    await expect(tab.locator('.portal')).toHaveCount(0)
  }
  await login(password)
  await expect(client.getByRole('alert')).toContainText('已停用')
})

test('访客在工作台消息送达前转人工，服务端拒绝过期身份，切回 AI 后按原身份重试', async ({
  page,
  context,
}) => {
  const client = await context.newPage()
  await guestLogin(client)
  const created = client.waitForResponse('**/api/client/sessions')
  await button(client, '耳机保修多久？').click()
  const { id }: Session = await (await created).json()
  await expect(client.locator('.portal-turn.assistant')).toBeVisible()
  await page.goto('/studio#sessions/' + id)
  const draft = page.locator('.composer textarea')
  const badge = page.locator('.session-item.selected .session-draft')
  const text = '查订单 SC20260519'
  await draft.fill(text)
  await expect(badge).toHaveText('草稿')
  const path = '**/api/sessions/' + id + '/messages'
  // Delay only the outgoing request. Both HTTP responses and SSE patches come from the real server.
  let release!: () => void
  let markSent!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const entered = new Promise<void>((resolve) => {
    markSent = resolve
  })
  await page.route(
    path,
    async (route) => {
      markSent()
      await gate
      await route.continue()
    },
    { times: 1 },
  )
  const conflict = page.waitForResponse(path)
  try {
    await button(page, '发送').click()
    await entered
    await expect(badge).toHaveText('发送中')
    await button(client, '转人工').click()
    await expect(button(client, '已转人工')).toBeVisible()
    await expect(draft).toHaveAttribute('placeholder', /人工回复/)
    await expect(draft).toBeEmpty()
    await expect(badge).toHaveCount(0)
  } finally {
    release()
  }
  expect((await conflict).status()).toBe(409)
  await button(page, '恢复 AI').click()
  await expect(page.getByRole('alert')).toContainText('会话状态已变化')
  await expect(draft).toHaveValue(text)
  await expect(badge).toHaveText('发送失败')
  await expect(badge.locator('svg[aria-hidden="true"]')).toBeVisible()
  await button(page, '重试发送').click()
  await expect(client.locator('.portal-turn.assistant').last()).toContainText('已发货')
  await expect(badge).toHaveCount(0)
  await expect(client.locator('.portal-turn.operator')).toHaveCount(0)
  await expect(client.locator('.portal-turn.user p')).toHaveText(['耳机保修多久？', text])
  await button(page, '会话操作').click()
  await button(page, '暂停接待').click()
  await expect(client.getByText('接待已暂停')).toBeVisible()
  await button(client, '结束咨询').click()
  await expect(page.locator('.inactive')).toContainText('会话已结束')
  await page.reload()
  await expect(page.locator('.transcript .bubble').filter({ hasText: text })).toHaveCount(1)
})

// Simulate only browser speech events with a silent Web Audio track. The app's own
// getUserMedia consumer, HTTP delivery, rules, persistence and SSE remain in use.
async function speechEvents(page: Page) {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const source = new AudioContext()
      const stream = source.createMediaStreamDestination().stream
      const track = stream.getAudioTracks()[0]
      const stop = track.stop.bind(track)
      track.stop = () => {
        stop()
        void source.close()
      }
      return stream
    }
    Object.defineProperty(window, 'SpeechRecognition', {
      value: class {
        onresult!: (data: unknown) => void
        receive = (e: Event) => {
          const { transcript, isFinal } = (e as CustomEvent).detail
          this.onresult({ resultIndex: 0, results: [{ 0: { transcript }, isFinal }] })
        }
        start() {
          window.addEventListener('test-words', this.receive)
        }
        abort() {
          window.removeEventListener('test-words', this.receive)
        }
      },
    })
    let first = true
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        speak(utterance: SpeechSynthesisUtterance) {
          document.body.dataset.reading = utterance.text
          const finish = () => utterance.dispatchEvent(new Event('end'))
          if (first) window.addEventListener('finish-reading', finish, { once: true })
          else queueMicrotask(finish)
          first = false
        },
        cancel() {
          delete document.body.dataset.reading
        },
      },
    })
  })
}

const words = (page: Page, transcript: string, isFinal = true) =>
  page.evaluate((detail) => window.dispatchEvent(new CustomEvent('test-words', { detail })), {
    transcript,
    isFinal,
  })

test('访客语音提交临时转写和终稿，工作台收到同一轮次，打断后回到文字并刷新核对', async ({
  page,
  context,
}) => {
  const client = await context.newPage()
  await speechEvents(client)
  await guestLogin(client)
  const created = client.waitForResponse('**/api/client/sessions')
  await button(client, '语音咨询').click()
  const { id, channel }: Session = await (await created).json()
  expect(channel).toBe('voice')
  await expect(button(client, '静音')).toBeVisible()
  await page.goto('/studio#sessions/' + id)
  await expect(page.locator('.conversation')).toBeVisible()
  const path = '**/api/client/sessions/' + id
  const partial = client.waitForResponse(path + '/partial')
  await words(client, '查订单', false)
  expect((await partial).ok()).toBe(true)
  await expect(client.locator('.voice-call')).toContainText('查订单')
  await expect(page.locator('.transcript .bubble')).toHaveCount(0)
  const text = '查订单 SC20260519'
  await words(client, text)
  await expect(client.locator('.voice-call')).toContainText('已发货')
  await expect(client.locator('body')).toHaveAttribute('data-reading', /已发货/)
  await expect(page.locator('.transcript')).toContainText('已发货')
  const interrupted = client.waitForResponse(path + '/interrupt')
  await button(client, '打断').click()
  expect((await interrupted).ok()).toBe(true)
  await expect(client.locator('.voice-call h1')).toHaveText('正在聆听')
  await button(client, '静音').click()
  await expect(button(client, '打开麦克风')).toBeVisible()
  await button(client, '返回文字').click()
  await client.reload()
  await expect(client.locator('.portal-turn.user p')).toHaveText([text])
  await expect(client.locator('.portal-turn.assistant')).toContainText('已发货')
  await button(client, '结束咨询').click()
  await expect(page.locator('.inactive')).toContainText('会话已结束')
})

test('关闭打断时，播报结束后 20 ms 到达的新终稿不能抢在已排队的终稿前面', async ({ page, request }) => {
  const state = async (): Promise<State> => (await request.get('/api/state')).json()
  const { interruption } = await state()
  const first = '第一句要查询订单 SC20260519'
  const second = '第二句要查询订单 SC20260518'
  let id = ''
  let saved: string[]
  try {
    await page.goto('/studio#voice?tab=interruptions')
    await page.locator('.ip-options button').filter({ hasText: '关闭打断' }).click()
    if (interruption.mode !== 'off') {
      await button(page, '保存设置').click()
      await expect(page.getByRole('status')).toContainText('已保存打断设置')
    }
    await speechEvents(page)
    await page.goto('/studio#voice')
    await page.reload()
    const created = page.waitForResponse('**/api/sessions')
    await button(page, '开始对话').click()
    id = (await (await created).json()).id
    await expect(button(page, '关闭麦克风')).toBeVisible()
    await words(page, '你好')
    await expect(page.locator('body')).toHaveAttribute('data-reading', /.+/)
    await words(page, first)
    await page.evaluate((transcript) => {
      window.dispatchEvent(new Event('finish-reading'))
      setTimeout(
        () => window.dispatchEvent(new CustomEvent('test-words', { detail: { transcript, isFinal: true } })),
        20,
      )
    }, second)
    const lines = page.locator('.caption.user p')
    await expect(lines).toHaveCount(3)
    const session = (await state()).sessions.find((s) => s.id === id)!
    saved = session.messages.filter((m) => m.role === 'user').map((m) => m.text)
    await expect(lines).toHaveText(saved)
    expect(saved[0]).toBe('你好')
    expect(saved.slice(1).sort()).toEqual([first, second].sort())
    await button(page, '结束通话').click()
    await expect(button(page, '重新开始')).toBeVisible()
  } finally {
    if (id && (await state()).sessions.find((s) => s.id === id)?.status !== 'ended') {
      await request.post('/api/sessions/' + id + '/end', { data: {} })
    }
    await request.post('/api/interruption', { data: interruption })
  }
  expect(saved).toEqual(['你好', first, second])
})
