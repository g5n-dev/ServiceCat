import { expect, test, type Page } from '@playwright/test'
import type { Session, State } from '../shared'
import { newWorkspace } from './commitFixture'

declare global {
  interface Window {
    streamFixture: (action: 'progress' | 'finish' | 'reload') => void
  }
}

async function fixture(page: Page) {
  const { prefix } = await newWorkspace(page)
  await page.addInitScript(() => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener('snapshot', (event) => {
          const state: State = JSON.parse(event.data)
          if (state.sessions.length) return
          const now = Date.now()
          const make = (id: string): Session => ({
            id,
            name: '顾客' + id,
            agentId: 'mia',
            status: 'active',
            channel: 'voice',
            intents: [],
            createdAt: now,
            updatedAt: now,
            pendingReply: { turnId: 'input-' + id, startedAt: now - 5000, text: '请稍候' },
            messages: [
              { id: 'input-' + id, role: 'user', text: '查订单', createdAt: now },
              {
                id: 'shared-id',
                turnId: 'input-' + id,
                role: 'assistant',
                text: '',
                streaming: true,
                createdAt: now + 1,
              },
            ],
          })
          const a = make('A'),
            b = make('B')
          state.sessions = [a, b]
          Object.defineProperty(event, 'data', { value: JSON.stringify(state) })
          const emit = (kind: string, data: unknown) =>
            this.dispatchEvent(new MessageEvent(kind, { data: JSON.stringify(data) }))
          window.streamFixture = (action) => {
            if (action === 'reload') {
              emit('snapshot', { ...state, sessions: [make('B')] })
              return
            }
            if (action === 'finish') {
              delete b.pendingReply
              Object.assign(b.messages[1], { text: '乙已结束', streaming: false })
              emit('patch', { sessions: [b], events: [], tasks: [] })
            }
            emit('tokens', [
              { sessionId: 'A', messageId: 'shared-id', text: '甲的进度' },
              { sessionId: 'B', messageId: 'shared-id', text: '乙的进度' },
              { sessionId: 'missing', messageId: 'shared-id', text: '错误内容' },
            ])
          }
        })
      }
    }
  })
  return prefix
}

test('切换会话、最终 patch 和整页快照均不会串入旧回复', async ({ page }) => {
  const prefix = await fixture(page)
  await page.goto(prefix + '/studio#sessions/A')
  const transcript = page.locator('.transcript')
  await expect(transcript).toContainText('请稍候')
  await page.evaluate(() => window.streamFixture('progress'))
  await expect(transcript).toContainText('甲的进度')
  const item = page.locator('.session-item').filter({ hasText: '顾客B' })
  await expect(item).toContainText('乙的进度')
  await item.click()
  await expect(transcript).toContainText('乙的进度')
  await page.evaluate(() => window.streamFixture('finish'))
  await expect(transcript).toContainText('乙已结束')
  await expect(transcript.locator('.cursor')).toHaveCount(0)
  await page.evaluate(() => window.streamFixture('reload'))
  await expect(transcript).toContainText('请稍候')
  await expect(page.locator('.inbox')).not.toContainText('乙的进度')
})

test('首帧撤销等待提示，字幕和轮次详情持续接收更新', async ({ page }) => {
  const prefix = await fixture(page)
  await page.goto(prefix + '/studio#voice/A')
  const status = page.locator('.v-status p')
  await expect(status).toContainText('请稍候')
  await page.evaluate(() => window.streamFixture('progress'))
  await expect(status).toContainText('甲的进度')
  await expect(page.locator('.captions')).toContainText('甲的进度')
  await page.goto(prefix + '/studio#quality/input-A?tab=metrics')
  await expect(page.locator('.tm-answer .td-bubble')).toContainText('甲的进度')
})

test('全局搜索和会话选择器按需匹配流式正文，收尾后只显示已确认内容', async ({ page }) => {
  const prefix = await fixture(page)
  await page.goto(prefix + '/studio#sessions/A')
  await expect(page.locator('.transcript')).toContainText('请稍候')
  await page.locator('.inbox-compare').click()
  const options = page.locator('.sp-options')
  await expect(options).toContainText('生成中')
  await page.evaluate(() => window.streamFixture('progress'))
  await expect(options).toContainText('乙的进度')
  const query = page.getByLabel('搜索对比会话')
  await query.fill('乙的进')
  await expect(options.locator('.sp-option')).toHaveCount(1)
  await expect(options).toContainText('乙的进度')
  await query.fill('')
  await expect(options.locator('.sp-option')).toHaveCount(2)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+k')
  await page.locator('.command input').fill('乙的进')
  const hit = page.locator('.command .message-hit')
  await expect(hit).toContainText('乙的进度')
  await page.evaluate(() => window.streamFixture('finish'))
  await expect(hit).toHaveCount(0)
  await page.locator('.command input').fill('乙已结束')
  await expect(hit).toContainText('顾客B')
})
