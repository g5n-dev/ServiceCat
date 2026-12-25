import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browserTranscript, browserUpdates } from '../web/browserTranscript.ts'
import { uncertainRecognition } from '../recognition.ts'
import { buildTurns } from '../turns.ts'
import type { State } from '../shared.ts'
import { environment } from './httpFixture.ts'

const query = { transcript: '查订单', confidence: 0.97 }
const order = { transcript: ' SC20260519', confidence: 0.92 }
const other = { transcript: ' SC20260518', confidence: 0.2 }

test('多段逐个替换成完整候选，保留首部与末尾，分段分数不冒充整句分数', () => {
  assert.deepEqual(browserTranscript([[query], [order, other], [{ transcript: '。' }]]), {
    text: '查订单 SC20260519。',
    recognition: { minSegmentConfidence: 0.92, alternatives: [{ text: '查订单 SC20260518。' }] },
  })
  assert.deepEqual(browserTranscript([[order, other]]), {
    text: 'SC20260519',
    recognition: { confidence: 0.92, alternatives: [{ text: 'SC20260518', confidence: 0.2 }] },
  })
  assert.deepEqual(browserTranscript([[{ transcript: '查订单' }], [{ transcript: ' SC20260519' }]]), {
    text: '查订单 SC20260519',
  })
  const many = browserTranscript([
    [query],
    [order, ...['1', '2', '3', '4'].map((transcript) => ({ transcript }))],
  ])
  assert.equal(many.recognition?.incompleteAlternatives, true)
  assert.equal(many.recognition?.alternatives?.length, 3)
  const long = browserTranscript([[query], [order, { transcript: 'X'.repeat(501) }]])
  assert.equal(long.recognition?.alternatives, undefined)
  assert.ok(uncertainRecognition(long.recognition))
})

test('同批多段听写的低分、订单分歧和不完整候选阻止预取和执行，等价只读与明确请求正常执行', async (t) => {
  const { admin } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'voice' }, 201)
  const path = '/sessions/' + id
  const uncertain = [
    browserTranscript([[query], [{ ...order, confidence: 0.2 }]]),
    browserTranscript([[query], [order, other]]),
    browserTranscript([[query], [order, { transcript: 'X'.repeat(501) }]]),
  ]
  for (const input of uncertain) {
    assert.equal((await admin.call(path + '/partial', input)).intent, null)
    await admin.call(path + '/messages', input)
  }
  const state: State = await admin.call('/state')
  assert.equal(state.tasks.length, 0)
  const blocked = buildTurns(state).map((turn) => turn.input.caseInfo?.recognition)
  assert.deepEqual(
    blocked.map((r) => r?.decision),
    ['conflict', 'conflict', 'low'],
  )
  assert.equal(blocked[2]?.confidence, undefined)
  assert.equal(blocked[2]?.minSegmentConfidence, 0.2)
  assert.ok(!JSON.stringify(state.sessions.find((s) => s.id === id)).includes('SC20260518'))
  await admin.call(path + '/messages', browserTranscript([[query, { transcript: '请查订单' }], [order]]))
  await admin.call(path + '/messages', browserTranscript([[query], [order]]))
  const confirmed: State = await admin.call('/state')
  assert.deepEqual(
    buildTurns(confirmed)
      .slice(0, 2)
      .map((turn) => turn.input.caseInfo?.recognition?.decision),
    ['accepted', 'equivalent'],
  )
  assert.equal(confirmed.tasks.length, 2)
  await admin.call(path + '/messages', { text: '查订单', recognition: { minSegmentConfidence: -1 } }, 400)
})

test('连续识别更新只发送新增终稿，未变的临时前缀参与本次消歧', () => {
  const old = { 0: { transcript: '上轮' }, isFinal: true, length: 1 }
  const first = { 0: query, isFinal: false, length: 1 }
  const second = { 0: order, 1: other, isFinal: false, length: 2 }
  const draft = browserUpdates([old, first, second], 2)
  assert.equal(draft.complete.text, '')
  assert.equal(draft.preview.text, '查订单 SC20260519')
  assert.ok(uncertainRecognition(draft.preview.recognition))
  const final = browserUpdates([old, { ...first, isFinal: true }, { ...second, isFinal: true }], 1)
  assert.deepEqual(final.complete, draft.preview)
  assert.equal(final.preview.text, '')
})
