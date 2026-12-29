import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Message } from '../shared.ts'
import { streamingText, streamingTokens } from '../web/streamingDrafts.ts'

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
  assert.deepEqual([streamingText(a), streamingText(b), streamingText(other)], ['甲的全文', '乙', '另一账号'])
  assert.equal(a.text, '初始甲')
  first.clear()
  first.publish([update('a', '登出后迟到')])
  second.publish([update('a', '新内容')])
  assert.deepEqual([streamingText(a), streamingText(other)], ['甲的全文', '新内容'])
})

test('收尾和中断以已落地内容为准，迟到帧不能创建、复活或污染下一个回复', () => {
  const source = streamingTokens()
  const draft = reply('已有前缀')
  source.publish([update('a', '没有对应草稿')])
  source.bind([{ id: 'a', messages: [draft] }])
  assert.equal(streamingText(draft), '已有前缀')
  const final = { ...draft, streaming: false, text: '已确认' }
  source.bind([{ id: 'a', messages: [final] }])
  source.publish([update('a', '结束后')])
  assert.equal(streamingText(final), '已确认')
  const next = reply('')
  source.bind([{ id: 'a', messages: [next] }])
  source.publish([update('a', '第一段')])
  source.bind([{ id: 'a', messages: [] }])
  source.publish([update('a', '中断后')])
  assert.deepEqual([streamingText(draft), streamingText(next)], ['已有前缀', '第一段'])
})
