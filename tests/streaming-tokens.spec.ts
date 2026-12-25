import { expect, test, type Page } from '@playwright/test'
import type { Message, Session, State } from '../shared'
import { streamingText, streamingTokens } from '../web/streamingDrafts'
import { newWorkspace } from './commitFixture'

const reply = (text: string): Message => ({
  id: 'shared-id',
  createdAt: 1,
  text,
  role: 'assistant',
  streaming: true,
})
const update = (sessionId: string, text: string) => ({ sessionId, messageId: 'shared-id', text })

test('增量只到达本连接、当前会话内声明的流式消息，同号消息与旧账号彼此独立', () => {
  const first = streamingTokens()
  const second = streamingTokens()
  const a = reply('初始甲'),
    b = reply('初始乙'),
    other = reply('另一账号')
  first.bind([
    { id: 'a', messages: [a] },
    { id: 'b', messages: [b] },
  ])
  second.bind([{ id: 'a', messages: [other] }])
  first.publish([update('a', '甲'), update('b', '乙'), update('a', '甲的全文'), update('unknown', '错投')])
  expect([streamingText(a), streamingText(b), streamingText(other)]).toEqual(['甲的全文', '乙', '另一账号'])
  expect(a.text).toBe('初始甲')
  first.clear()
  first.publish([update('a', '登出后迟到')])
  second.publish([update('a', '新内容')])
  expect([streamingText(a), streamingText(other)]).toEqual(['甲的全文', '新内容'])
})

test('收尾和中断以已落地内容为准，迟到帧不能创建、复活或污染下一个回复', () => {
  const source = streamingTokens()
  const draft = reply('已有前缀')
  source.publish([update('a', '没有对应草稿')])
  source.bind([{ id: 'a', messages: [draft] }])
  expect(streamingText(draft)).toBe('已有前缀')
  const final = { ...draft, streaming: false, text: '已确认' }
  source.bind([{ id: 'a', messages: [final] }])
  source.publish([update('a', '结束后')])
  expect(streamingText(final)).toBe('已确认')
  const next = reply('')
  source.bind([{ id: 'a', messages: [next] }])
  source.publish([update('a', '第一段')])
  source.bind([{ id: 'a', messages: [] }])
  source.publish([update('a', '中断后')])
  expect([streamingText(draft), streamingText(next)]).toEqual(['已有前缀', '第一段'])
})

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
