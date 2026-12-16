import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'

function gate() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

async function audioPage(page: Page, deferGrant: boolean) {
  const { prefix } = await newWorkspace(page)
  // The browser has no access to a real microphone or a speech provider.
  await page.addInitScript((deferGrant) => {
    let requests = 0
    navigator.mediaDevices.getUserMedia = async () => {
      const n = ++requests
      document.body.dataset.attempt = String(n)
      if (deferGrant && n === 1)
        await new Promise((resolve) => window.addEventListener('grant', resolve, { once: true }))
      const ctx = new AudioContext()
      const stream = ctx.createMediaStreamDestination().stream
      const track = stream.getAudioTracks()[0]
      const stop = track.stop.bind(track)
      track.stop = () => {
        stop()
        document.body.dataset.stopped = String(n)
        void ctx.close()
      }
      return stream
    }
    Object.defineProperty(window, 'SpeechRecognition', {
      value: class {
        onresult!: (v: unknown) => void
        start() {
          document.body.dataset.started = String(requests)
          const transcript = () =>
            this.onresult({ resultIndex: 0, results: [{ 0: { transcript: '你好' }, isFinal: true }] })
          // A recognition callback already scheduled when abort() was issued.
          window.addEventListener('late-transcript', transcript, { once: true })
          window.addEventListener('transcript', transcript, { once: true })
        }
        abort() {
          document.body.dataset.recognition = 'stopped'
        }
      },
    })
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        speak() {
          document.body.dataset.player = 'speaking'
        },
        cancel() {
          document.body.dataset.player = 'stopped'
        },
      },
    })
  }, deferGrant)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const body = page.locator('body')
  const emit = (name: string) => page.evaluate((name) => window.dispatchEvent(new Event(name)), name)
  return { prefix, body, button, emit }
}
async function guest(page: Page, deferGrant = false) {
  const { prefix, body, button, emit } = await audioPage(page, deferGrant)
  await page.goto(prefix + '/chat')
  await button('以访客身份咨询').click()
  await expect(button('语音咨询')).toBeEnabled()
  return { body, button, emit }
}

async function holdSignOut(page: Page, fail: boolean, staff = false) {
  const path = staff ? '**/api/auth/logout' : '**/api/client/auth/logout'
  const pending = gate()
  await page.route(
    path,
    async (route) => {
      await pending.wait
      if (fail) await route.fulfill({ status: 503, json: { error: '退出请求未完成' } })
      else await route.continue()
    },
    { times: 1 },
  )
  const sent = page.waitForRequest(path)
  await page.getByRole('button', { name: staff ? '退出登录' : '退出', exact: true }).click()
  await sent
  return pending.release
}

test('访客退出期间迟到的授权立即释放，退出失败也必须手动重开语音', async ({ page }) => {
  const { button, body, emit } = await guest(page, true)
  await button('语音咨询').click()
  await expect(body).toHaveAttribute('data-attempt', '1')
  const release = await holdSignOut(page, true)
  try {
    await emit('grant')
    await expect(body).toHaveAttribute('data-stopped', '1')
    await expect(body).not.toHaveAttribute('data-started', /.+/)
    await expect(button('语音咨询')).toBeDisabled()
    await expect(button('退出')).toBeDisabled()
  } finally {
    release()
  }
  await expect(button('语音咨询')).toBeEnabled()
  await expect(body).toHaveAttribute('data-attempt', '1')
  await expect(page.locator('.voice-call')).toHaveCount(0)
  await button('语音咨询').click()
  await expect(body).toHaveAttribute('data-started', '2')
  await button('返回文字').click()
  await expect(body).toHaveAttribute('data-stopped', '2')
})

test('访客点击退出立即关闭收音和播报，延迟的识别终稿不产生新消息', async ({ page }) => {
  const { button, body, emit } = await guest(page)
  const messages: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/messages') && r.method() === 'POST') messages.push(r.postDataJSON().text)
  })
  await button('语音咨询').click()
  await expect(button('静音')).toBeVisible()
  await emit('transcript')
  await expect(body).toHaveAttribute('data-player', 'speaking')
  const release = await holdSignOut(page, false)
  try {
    await expect(body).toHaveAttribute('data-stopped', '1')
    await expect(body).toHaveAttribute('data-recognition', 'stopped')
    await expect(body).toHaveAttribute('data-player', 'stopped')
    await emit('late-transcript')
    await expect(page.getByTitle('朗读')).toBeDisabled()
    await expect(button('语音咨询')).toBeDisabled()
  } finally {
    release()
  }
  await expect(button('以访客身份咨询')).toBeVisible()
  expect(messages).toEqual(['你好'])
})

test('退出失败后迟到的语音建会回执不会开启麦克风，主动重试沿用原会话', async ({ page }) => {
  const { button, body } = await guest(page)
  const created = gate(),
    receipt = gate()
  const path = '**/api/client/sessions'
  let id = ''
  await page.route(path, async (route) => {
    if (id) return route.continue()
    const response = await route.fetch()
    id = (await response.json()).id
    created.release()
    await receipt.wait
    await route.fulfill({ response })
  })
  const first = page.waitForResponse(path)
  await button('语音咨询').click()
  try {
    await created.wait
    const release = await holdSignOut(page, true)
    release()
    await expect(button('退出')).toBeEnabled()
  } finally {
    receipt.release()
  }
  await first
  await expect(button('语音咨询')).toBeEnabled()
  await expect(body).not.toHaveAttribute('data-attempt', /.+/)
  const retry = page.waitForResponse(path)
  await button('语音咨询').click()
  expect((await (await retry).json()).id).toBe(id)
  await expect(body).toHaveAttribute('data-started', '1')
  await button('返回文字').click()
})

async function operator(page: Page, deferGrant: boolean) {
  const { prefix, body, button, emit } = await audioPage(page, deferGrant)
  const name = '运营员甲',
    password = randomUUID()
  const api = prefix + '/api'
  expect(
    (await page.request.post(api + '/auth/users', { data: { name, password, role: 'operator' } })).ok(),
  ).toBeTruthy()
  expect((await page.request.post(api + '/auth/login', { data: { name, password } })).ok()).toBeTruthy()
  await page.goto(prefix + '/studio#voice')
  await expect(page.locator('button.profile')).toHaveAttribute('title', name)
  await button('开始对话').click()
  await expect(body).toHaveAttribute('data-attempt', '1')
  if (!deferGrant) await expect(button('关闭麦克风')).toBeVisible()
  await page.locator('button.profile').click()
  await expect(page.getByRole('dialog')).toContainText('运营员甲 · 运营')
  return { body, button, emit }
}

for (const deferGrant of [true, false])
  test(
    deferGrant ? '运营退出期间迟到的麦克风授权不应再开启收音' : '运营退出期间立即释放麦克风并拒绝迟到的转写',
    async ({ page }) => {
      const { body, emit, button } = await operator(page, deferGrant)
      const messages: string[] = []
      page.on('request', (r) => {
        if (r.url().endsWith('/messages') && r.method() === 'POST') messages.push(r.postDataJSON().text)
      })
      const release = await holdSignOut(page, true, true)
      try {
        await expect(button('退出登录')).toBeDisabled()
        if (deferGrant) await emit('grant')
        await emit('late-transcript')
        await expect(body).toHaveAttribute('data-stopped', '1')
        if (deferGrant) await expect(body).not.toHaveAttribute('data-started', '1')
        else await expect(body).toHaveAttribute('data-recognition', 'stopped')
        await expect(body).not.toHaveAttribute('data-player', 'speaking')
        expect(messages).toEqual([])
      } finally {
        release()
      }
      await expect(button('退出登录')).toBeEnabled()
      await page.keyboard.press('Escape')
      await expect(button('打开麦克风')).toBeVisible()
      await expect(body).toHaveAttribute('data-attempt', '1')
      await button('打开麦克风').click()
      await expect(body).toHaveAttribute('data-started', '2')
      await button('关闭麦克风').click()
      await expect(body).toHaveAttribute('data-stopped', '2')
      expect(messages).toEqual([])
    },
  )
