import { expect, test, type Page } from '@playwright/test'
import type { Session, State } from '../shared'
import { newWorkspace } from './commitFixture'

type Capture = {
  events: string[]
  send: (kind: 'append' | 'tokens' | 'finish', text: string) => void
}
declare global {
  interface Window {
    liveCapture: Capture
  }
}

// Feed the same EventSource channels as a real chat. No microphone, TTS
// provider, customer session or SIM device is needed for these UI checks.
async function liveConversation(page: Page, view: 'voice' | 'sessions', search = '') {
  const { prefix } = await newWorkspace(page)
  await page.addInitScript(() => {
    const events: string[] = []
    const animate = Element.prototype.animate
    Element.prototype.animate = function (frames, options) {
      const animation = animate.call(this, frames, options)
      if (animation.id === 'live-arrival' || animation.id === 'live-signal') events.push(animation.id)
      return animation
    }
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener('snapshot', (event) => {
          const state: State = JSON.parse(event.data)
          const now = Date.now()
          const session: Session = {
            id: 'stream-fixture',
            name: '实时展示',
            channel: 'voice',
            agentId: 'mia',
            status: 'active',
            intents: [],
            createdAt: now,
            updatedAt: now,
            messages: Array.from({ length: 26 }, (_, i) => ({
              id: 'm-' + i,
              text: '历史消息 ' + i,
              role: i % 2 ? 'assistant' : 'user',
              createdAt: now - 26000 + i * 1000,
            })),
          }
          state.sessions.unshift(session)
          Object.defineProperty(event, 'data', { value: JSON.stringify(state) })
          window.liveCapture = {
            events,
            send: (kind, text) => {
              const emit = (type: string, data: unknown) =>
                this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }))
              if (kind === 'append') {
                session.messages.push({
                  id: 'm-' + session.messages.length,
                  text,
                  role: 'assistant',
                  streaming: true,
                  createdAt: now + session.messages.length,
                })
                emit('patch', { sessions: [session], tasks: [], events: [] })
              } else {
                const msg = session.messages.at(-1)!
                msg.text = text
                if (kind === 'finish') {
                  msg.streaming = false
                  emit('patch', { sessions: [session], tasks: [], events: [] })
                } else emit('tokens', [{ sessionId: session.id, messageId: msg.id, text }])
              }
            },
          }
        })
      }
    }
  })
  await page.goto(prefix + '/studio#' + view + '/stream-fixture' + search)
  const log = page.locator(view === 'voice' ? '.captions' : '.transcript')
  const field = page.locator(view === 'voice' ? '.voice-footer form input' : '.composer textarea')
  await expect(log).toContainText('历史消息 25')
  const distance = () => log.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
  await expect.poll(distance).toBeLessThan(2)
  const arrivals = () =>
    page.evaluate(() => window.liveCapture.events.filter((x) => x === 'live-arrival').length)
  expect(await arrivals()).toBe(0)
  return { log, field, distance, arrivals }
}

for (const view of ['voice', 'sessions'] as const)
  test(view + ' · 跟随只在新消息到达时入场，连续增量不抢输入焦点，阅读位置可暂停和恢复', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const { log, field, distance, arrivals } = await liveConversation(page, view)
    await field.focus()
    await page.evaluate(() => window.liveCapture.send('append', '第一段'))
    await expect(log).toContainText('第一段')
    await expect.poll(arrivals).toBe(1)
    await expect(log.locator('.cursor')).toBeVisible()
    await expect(field).toBeFocused()
    await page.evaluate(async () => {
      for (let i = 1; i <= 24; i++) {
        window.liveCapture.send('tokens', '新词'.repeat(i * 5) + '第' + i + '帧')
        await new Promise(requestAnimationFrame)
      }
    })
    await expect(log).toContainText('第24帧')
    await expect.poll(distance).toBeLessThan(2)
    expect(await arrivals()).toBe(1)
    await expect(field).toBeFocused()
    await log.evaluate((el) => {
      el.scrollTop = 100
    })
    const jump = page.getByRole('button', { name: '回到最新', exact: true })
    await expect(jump).toBeVisible()
    await page.evaluate(() => {
      window.liveCapture.send('append', '离开底部')
      window.liveCapture.send('tokens', '离开底部的更新'.repeat(150))
    })
    await expect(jump.locator('b')).toHaveText('1')
    await expect(log).toContainText('离开底部的更新')
    expect(await log.evaluate((el) => el.scrollTop)).toBeCloseTo(100, 0)
    expect(await arrivals()).toBe(1)
    await expect(field).toBeFocused()
    if (view === 'voice') {
      await page.locator('.voice-log').getByRole('button', { name: '运行状态' }).click()
      await page.locator('.voice-log').getByRole('button', { name: '实时字幕' }).click()
      await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBeCloseTo(100, 0)
    }
    await jump.click()
    await expect.poll(distance).toBeLessThan(2)
    await expect(jump).toBeHidden()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.evaluate(() => window.liveCapture.send('append', '减少动态效果'))
    await expect(log).toContainText('减少动态效果')
    await expect.poll(distance).toBeLessThan(2)
    expect(await arrivals()).toBe(1)
    expect(
      await log
        .locator('.cursor')
        .last()
        .evaluate((el) => getComputedStyle(el).animationName),
    ).toBe('none')
  })

test('等待流光只在正文出现前显示，减少动效或强制颜色下保留静态提示', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'none' })
  const { log, field, arrivals } = await liveConversation(page, 'sessions')
  await field.focus()
  await page.evaluate(() => window.liveCapture.send('append', ''))
  const waiting = log.locator('.reply-wait')
  const animation = () => waiting.evaluate((el) => getComputedStyle(el, '::before').animationName)
  await expect(waiting).toHaveText('正在生成…')
  await expect(page.locator('.reply-wait')).toHaveCount(1)
  await expect(log.locator('.cursor')).toBeHidden()
  await expect.poll(animation).toBe('sc-reply-wait')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(animation).toBe('none')
  await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'active' })
  await expect.poll(animation).toBe('none')
  await expect(waiting).toBeVisible()
  await page.emulateMedia({ forcedColors: 'none' })
  await page.evaluate(() => window.liveCapture.send('tokens', '好'))
  await expect(waiting).toHaveCount(0)
  await expect(log.locator('.bubble').last()).toHaveText('好')
  await expect(log.locator('.cursor')).toBeVisible()
  expect(await arrivals()).toBe(1)
  await expect(field).toBeFocused()
})

test('搜索定位在最后一句时仍能看到新消息数，回到最新后恢复跟随', async ({ page }) => {
  const { log, distance } = await liveConversation(page, 'sessions', '?message=m-25')
  await expect(log.locator('[data-match]')).toContainText('历史消息 25')
  const jump = page.getByRole('button', { name: '回到最新', exact: true })
  await expect(jump).toBeHidden()
  await page.evaluate(() => window.liveCapture.send('append', '新增回复'.repeat(90)))
  await expect(jump.locator('b')).toHaveText('1')
  await expect.poll(distance).toBeGreaterThan(20)
  await jump.click()
  await expect(log.locator('[data-match]')).toHaveCount(0)
  await expect.poll(distance).toBeLessThan(2)
  await page.evaluate(() => window.liveCapture.send('tokens', '后续内容'.repeat(180)))
  await expect(log).toContainText('后续内容')
  await expect.poll(distance).toBeLessThan(2)
  await expect(jump).toBeHidden()
})

for (const view of ['voice', 'sessions'] as const)
  test(view + ' · 稍晚送达的自动滚动事件不会把新卡片误判为用户上翻', async ({ page }) => {
    const { log, distance } = await liveConversation(page, view)
    const jump = page.locator(
      view === 'voice' ? '.voice-log .session-bottom button' : '.conversation .session-bottom button',
    )
    // The last pin was correct when the browser queued the scroll. Model
    // the next reply resizing the content before that event is delivered.
    await log.evaluate((el) => {
      const content = el.firstElementChild!
      const spacer = document.createElement('div')
      spacer.style.height = '403px'
      content.appendChild(spacer)
      el.dispatchEvent(new Event('scroll'))
    })
    await expect.poll(distance).toBeLessThan(2)
    await expect(jump).toHaveCount(0)
    await page.evaluate(() => window.liveCapture.send('append', '已发货，正在派送'))
    await expect(log).toContainText('正在派送')
    await expect.poll(distance).toBeLessThan(2)
    await log.evaluate((el) => {
      el.scrollTop -= 200
    })
    await expect(jump).toBeVisible()
    const previous = await log.evaluate((el) => el.scrollTop)
    await page.evaluate(() => window.liveCapture.send('tokens', '正在派送'.repeat(500)))
    await expect(log).toContainText('正在派送'.repeat(200))
    expect(await log.evaluate((el) => el.scrollTop)).toBeCloseTo(previous, 0)
  })

test('关闭对话动效后新消息和等待光带静止，仍跟随最新文字', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const { log, distance, arrivals } = await liveConversation(page, 'sessions')
  await page.getByRole('button', { name: '会话操作' }).click()
  await page.getByRole('switch', { name: '对话与图谱动效' }).click()
  await page.keyboard.press('Escape')
  await page.evaluate(() => window.liveCapture.send('append', ''))
  const wait = log.locator('.reply-wait')
  await expect(wait).toHaveText('正在生成…')
  expect(await wait.evaluate((el) => getComputedStyle(el, '::before').animationName)).toBe('none')
  await page.evaluate(() => window.liveCapture.send('tokens', '新文字'.repeat(150)))
  await expect(log).toContainText('新文字'.repeat(150))
  await expect.poll(distance).toBeLessThan(2)
  await expect(log.locator('.cursor')).toHaveCSS('animation-name', 'none')
  expect(await arrivals()).toBe(0)
})

for (const view of ['voice', 'sessions'] as const)
  test(view + ' · 流式编号只在定稿时强调一次，重新开启动效不会重放旧消息', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const { log, field } = await liveConversation(page, view)
    const ids = log.locator('button.dt-entity[data-kind="code"]')
    await field.focus()
    await page.evaluate(() => window.liveCapture.send('append', '物流单号 SC202605'))
    await page.evaluate(() => window.liveCapture.send('tokens', '物流单号 SC20260518'))
    await expect(log).toContainText('物流单号 SC20260518')
    await expect(ids).toHaveCount(0)
    await page.evaluate(() => window.liveCapture.send('finish', '物流单号 SC20260519。'))
    await expect(ids).toHaveText('SC20260519')
    await expect(ids).toHaveCSS('animation-name', 'dt-light')
    await expect(field).toBeFocused()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect(ids).toHaveCSS('animation-name', 'none')
    await expect(ids).not.toHaveAttribute('data-arrival', 'true')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await expect(ids).toHaveCSS('animation-name', 'none')
    if (view === 'sessions') {
      const toggle = async () => {
        await page.getByRole('button', { name: '会话操作' }).click()
        await page.getByRole('switch', { name: '对话与图谱动效' }).click()
        await page.keyboard.press('Escape')
      }
      await toggle()
      await page.evaluate(() => window.liveCapture.send('append', 'SC2026051'))
      await page.evaluate(() => window.liveCapture.send('finish', '另一笔 SC20260518'))
      await expect(ids).toHaveCount(2)
      await toggle()
      await expect(ids.last()).toHaveCSS('animation-name', 'none')
    }
  })
