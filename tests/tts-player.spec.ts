import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'

declare global {
  interface Window {
    mixAudit: {
      voice?: MediaElementAudioSourceNode
      gains: GainNode[]
      starts: { offset: number; track: AudioBufferSourceNode }[]
      stops: number
    }
  }
}

// Observe actual Web Audio nodes without replacing decoding or playback. Both
// files are existing ambience assets. This test never synthesizes a signal.
async function openPlayer(page: Page) {
  const { prefix } = await newWorkspace(page)
  await page.addInitScript(() => {
    const log: Window['mixAudit'] = { starts: [], stops: 0, gains: [] }
    window.mixAudit = log
    const media = AudioContext.prototype.createMediaElementSource
    AudioContext.prototype.createMediaElementSource = function (el) {
      const node = media.call(this, el)
      if (el.classList.contains('tts-source')) log.voice = node
      return node
    }
    const gain = AudioContext.prototype.createGain
    AudioContext.prototype.createGain = function () {
      const node = gain.call(this)
      log.gains.push(node)
      return node
    }
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (...args) {
      start.apply(this, args)
      if (this.context === log.voice?.context) log.starts.push({ offset: args[1] || 0, track: this })
    }
    const stop = AudioBufferSourceNode.prototype.stop
    AudioBufferSourceNode.prototype.stop = function (...args) {
      stop.apply(this, args)
      if (this.context === log.voice?.context) log.stops++
    }
  })
  const loads: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/ambience/')) loads.push(path)
  })
  await page.goto(prefix + '/studio#quality?tab=training')
  await page.getByRole('button', { name: '添加 TTS 拟人度听评' }).click()
  await page.locator('.tts-review input[type=file]').setInputFiles('public/ambience/street.mp3')
  const player = page.locator('.tts-player')
  const audio = player.locator('audio.tts-source')
  const button = (name: string) => player.getByRole('button', { name, exact: true })
  await expect(audio).toBeVisible()
  return { player, audio, button, loads }
}

test('原声无背景请求，混音随主轨播放、静音、调节增益、跳转和暂停，卸载后关闭', async ({ page }) => {
  const { audio, player, button, loads } = await openPlayer(page)
  await expect(button('原声')).toHaveAttribute('aria-pressed', 'true')
  await audio.evaluate((el: HTMLAudioElement) => el.play())
  expect(loads).toEqual([])
  expect(await page.evaluate(() => window.mixAudit.voice === undefined)).toBe(true)
  await button('咖啡厅').click()
  await expect(player).toHaveAttribute('data-status', 'ready')
  const starts = () => page.evaluate(() => window.mixAudit.starts.length)
  const active = () => page.evaluate(() => window.mixAudit.starts.length - window.mixAudit.stops)
  const gains = () =>
    page.evaluate(() => {
      const { gains, voice } = window.mixAudit
      const nodes = gains.filter((node) => node.context === voice?.context)
      return [nodes[0].gain.value, nodes.at(-1)!.gain.value]
    })
  await expect.poll(active).toBe(1)
  const gain = player.getByRole('slider', { name: '背景增益' })
  await expect(gain).toHaveValue('-12')
  await expect
    .poll(async () => {
      const [dry, wet] = await gains()
      return 20 * Math.log10(wet / dry)
    })
    .toBeCloseTo(-12, 1)
  await gain.press('End')
  await expect(gain).toHaveValue('0')
  await expect(page.locator('.range-tip')).toHaveText('0 dB')
  await expect.poll(async () => (await gains())[1]).toBeCloseTo(0.485, 2)
  const [dry, wet] = await gains()
  expect(dry + wet).toBeLessThanOrEqual(1)
  await audio.evaluate((el: HTMLAudioElement) => {
    el.muted = true
  })
  await expect.poll(async () => (await gains())[1]).toBe(0)
  await audio.evaluate((el: HTMLAudioElement) => {
    el.muted = false
    el.pause()
  })
  await expect.poll(active).toBe(0)
  await audio.evaluate((el: HTMLAudioElement) => {
    el.currentTime = 3
    el.playbackRate = 0.75
  })
  await audio.evaluate((el: HTMLAudioElement) => el.play())
  await expect.poll(starts).toBe(2)
  const track = await page.evaluate(() => {
    const { offset, track } = window.mixAudit.starts.at(-1)!
    return { offset, rate: track.playbackRate.value, loop: track.loop }
  })
  expect(track.offset).toBeCloseTo(3, 0)
  expect(track.rate).toBe(0.75)
  expect(track.loop).toBe(true)
  await button('街道').click()
  await expect.poll(starts).toBe(3)
  await expect(gain).toHaveValue('0')
  await gain.press('Home')
  await expect(gain).toHaveValue('-36')
  await button('重置为 −12 dB').click()
  await expect(gain).toHaveValue('-12')
  await button('原声').click()
  await expect.poll(active).toBe(0)
  await button('咖啡厅').click()
  await expect.poll(active).toBe(1)
  expect(loads).toEqual(['/ambience/cafe.mp3', '/ambience/street.mp3'])
  await page.getByRole('button', { name: '关闭本机试听' }).click()
  await expect(audio).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => window.mixAudit.voice?.context.state)).toBe('closed')
  expect(await page.evaluate(() => window.mixAudit.voice?.mediaElement.paused)).toBe(true)
  await expect(gain).toHaveValue('-12')
  await expect.poll(active).toBe(0)
  // Reattach the same fingerprint. Never resume automatically or reuse a
  // closed context, and keep the listening conditions in the draft.
  await page.locator('.tts-review input[type=file]').setInputFiles('public/ambience/street.mp3')
  await expect(audio).toBeVisible()
  await expect(button('咖啡厅')).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => page.evaluate(() => window.mixAudit.voice?.context.state)).toBe('suspended')
  await expect.poll(active).toBe(0)
  await audio.evaluate((el: HTMLAudioElement) => el.play())
  await expect.poll(active).toBe(1)
  await expect.poll(() => page.evaluate(() => window.mixAudit.voice?.context.state)).toBe('running')
})

test('环境声失败时保留原声和重试入口，切回原声取消未完成下载', async ({ page }) => {
  const { audio, player, button } = await openPlayer(page)
  await page.route('**/ambience/cafe.mp3', (r) => r.fulfill({ status: 503 }), { times: 1 })
  await button('咖啡厅').click()
  await expect(player.getByRole('alert')).toContainText('仅播放原声')
  await audio.evaluate((el: HTMLAudioElement) => el.play())
  await button('重试').click()
  await expect(player.getByRole('alert')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => window.mixAudit.starts.length)).toBe(1)
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/ambience/street.mp3', async (route) => {
    await held
    await route.continue()
  })
  const loading = page.waitForRequest('**/ambience/street.mp3')
  await button('街道').click()
  await loading
  await expect(player).toHaveAttribute('data-status', 'loading')
  const failed = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/ambience/street.mp3'))
  await button('原声').click()
  release()
  await failed
  await expect(player).toHaveAttribute('data-status', 'ready')
  await expect(player.getByRole('alert')).toHaveCount(0)
  expect(await page.evaluate(() => window.mixAudit.starts.length)).toBe(1)
})

test('窄屏逐个切换扩展场景，按需解码并只保留最近两种环境声', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  const { player, loads, button } = await openPlayer(page)
  const more = player.getByRole('combobox', { name: '更多环境' })
  // Disable the HTTP cache so a third decoded track can be distinguished
  // from an immediate replay of one of the last two tracks.
  await page.route('**/ambience/*.mp3', (route) => route.continue())
  const choose = async (label: string, key: string) => {
    await more.selectOption({ label })
    await expect(more).toHaveValue(key)
    await expect(player).toHaveAttribute('data-scene', key)
    await expect(player).toHaveAttribute('data-status', 'ready')
  }
  await choose('店内收银', 'shop')
  const slider = player.getByRole('slider', { name: '背景增益' })
  await slider.press('ArrowRight')
  await choose('客服坐席', 'office')
  await choose('店内收银', 'shop')
  await choose('地铁站厅', 'station')
  await choose('客服坐席', 'office')
  await choose('行驶车内', 'car')
  await choose('居家厨房', 'home')
  await choose('街边摊市', 'market')
  await expect(slider).toHaveValue('-11')
  expect(loads).toEqual(
    ['shop', 'office', 'station', 'office', 'car', 'home', 'market'].map((id) => '/ambience/' + id + '.mp3'),
  )
  expect(await player.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await button('原声').click()
  await expect(more).toHaveValue('')
  await expect(slider).toHaveCount(0)
})
