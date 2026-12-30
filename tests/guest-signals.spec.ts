import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

// The speech recognizer and speaker alone are simulated. Conversation,
// approval, playback reports, SSE and navigation all use the local app.
async function guestVoice(page: Page) {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const { prefix } = await newWorkspace(page)
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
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
    Object.defineProperty(window, 'SpeechRecognition', {
      value: class {
        onresult!: (data: unknown) => void
        receive = (event: Event) =>
          this.onresult({
            resultIndex: 0,
            results: [{ 0: { transcript: (event as CustomEvent).detail }, isFinal: true }],
          })
        start() {
          window.addEventListener('speak-input', this.receive)
        }
        abort() {
          window.removeEventListener('speak-input', this.receive)
        }
      },
    })
    let active: SpeechSynthesisUtterance | undefined
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        speak(utterance: SpeechSynthesisUtterance) {
          active = utterance
          active.dispatchEvent(new Event('start'))
        },
        cancel() {
          active = undefined
        },
        pause() {
          document.body.dataset.paused = 'yes'
        },
        resume() {
          document.body.dataset.paused = 'no'
        },
      },
    })
    window.addEventListener('playback-test', (event) =>
      active?.dispatchEvent(new Event((event as CustomEvent).detail)),
    )
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const speak = (detail: string) =>
    page.evaluate((detail) => window.dispatchEvent(new CustomEvent('speak-input', { detail })), detail)
  const finish = (detail: string) =>
    page.evaluate((detail) => window.dispatchEvent(new CustomEvent('playback-test', { detail })), detail)
  await page.goto(prefix + '/chat')
  await button('以访客身份咨询').click()
  await button('语音咨询').click()
  await expect(button('静音')).toBeVisible()
  const state = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
  return { errors, prefix, button, speak, finish, state }
}

test('访客通话进度从待审批跟踪到回执，暂停后静音不续播，手动朗读与自动播放分开回报', async ({
  page,
}, info) => {
  const { errors, prefix, button, speak, finish, state } = await guestVoice(page)
  await button('外观与语言').click()
  await page.getByRole('radio', { name: '粒子', exact: true }).check()
  await page.keyboard.press('Escape')
  await speak('取消订单 SC20260518')
  const log = page.getByRole('region', { name: '本次通话' })
  await expect(log).toContainText('取消订单 · 待审批')
  await expect(
    page.locator('.call-signals .meteor[data-stage]').filter({ hasText: '取消订单' }),
  ).toBeVisible()
  await expect(log).toContainText('正在播放')
  await button('暂停播放').click()
  await expect(page.locator('body')).toHaveAttribute('data-paused', 'yes')
  await button('静音').click()
  await expect(log).toContainText('播放暂停')
  await expect(page.locator('body')).toHaveAttribute('data-paused', 'yes')
  await button('继续播放').click()
  await expect(page.locator('body')).toHaveAttribute('data-paused', 'no')
  await page.screenshot({ path: info.outputPath('guest-call.png') })
  await button('打断').click()
  await expect(log).toContainText('播放已打断')
  const toggle = page.getByRole('switch', { name: '意图流星' })
  await toggle.click()
  await expect(page.locator('.call-signals .meteor')).toHaveCount(0)
  await toggle.click()
  await expect(page.locator('.call-signals .meteor')).toHaveCount(0)
  await button('处理进度').click()
  const turn = log.getByRole('button', { name: /SC20260518/ })
  await expect(turn).toContainText('待审批')
  const job = (await state()).tasks[0]
  expect((await page.request.post(prefix + '/api/tasks/' + job.id + '/approve', { data: {} })).ok()).toBe(
    true,
  )
  await expect(turn).toContainText('已完成')
  await turn.click()
  await expect(log.locator('[data-speaker=user]')).toBeFocused()
  await button('朗读文字').first().click()
  await expect(log).toContainText('正在播放')
  await finish('end')
  await expect(log).toContainText('播放完成')
  const receipts = async () =>
    (await state()).events
      .filter((e) => e.type === 'voice.playback')
      .map(({ data }) => [data.phase, data.manual])
  await expect.poll(receipts).toEqual([
    ['playing', false],
    ['interrupted', false],
    ['playing', true],
    ['ended', true],
  ])
  await button('返回文字').click()
  await expect(page.locator('.portal-turn.user')).toContainText('取消订单 · 已完成')
  await expect(page.locator('.portal-turn.assistant')).toContainText('播放完成')
  expect((await state()).tasks).toHaveLength(1)
  expect(errors).toEqual([])
})

test('访客窄屏英文减弱动态效果，播放失败可在原回复重试，退出通话后不重复朗读', async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 760 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' })
  const { errors, button, speak, finish, state } = await guestVoice(page)
  await button('外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await page.keyboard.press('Escape')
  await speak('查询订单 SC20260519')
  const log = page.getByRole('region', { name: 'Current call' })
  await expect(log).toContainText('Order lookup · Completed')
  await expect(log).toContainText('Playing')
  await expect(page.locator('.call-field canvas')).toHaveCount(1)
  const field = page.locator('canvas.sound-field')
  await expect(field).toHaveAttribute('data-raf', '0')
  await page.setViewportSize({ width: 360, height: 735 })
  await expect
    .poll(() =>
      field.evaluate((el: HTMLCanvasElement) => {
        const frame = el.getContext('2d')!.getImageData(0, 0, el.width, el.height)
        return frame.data.some((value, i) => i % 4 === 3 && value > 0)
      }),
    )
    .toBe(true)
  await finish('error')
  await expect(page.getByRole('alert')).toContainText('Playback failed')
  await page.screenshot({ path: info.outputPath('guest-call-en.png') })
  await button('Try reading again').click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(log).toContainText('Playing')
  await finish('end')
  await expect(log).toContainText('Playback finished')
  await button('Request progress').click()
  await expect(
    page.locator('.portal-stream').evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).resolves.toBe(true)
  await button('Back to text').click()
  await expect(page.locator('.portal-turn.assistant')).toContainText('Playback finished')
  expect((await state()).sessions[0].messages.filter((m) => m.role === 'user')).toHaveLength(1)
  expect(errors).toEqual([])
})
