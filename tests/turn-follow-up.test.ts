import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { EventRecord, Session, Task } from '../shared.ts'
import { buildTurns } from '../turns.ts'
import { browserReceipts, followUp, followUpSignals } from '../web/turnFollowUp.ts'

function sample() {
  const session: Session = {
    id: 's',
    agentId: 'a',
    channel: 'voice',
    name: 'call',
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
    intents: [],
    messages: [
      { id: 'question', role: 'user', text: '退款', createdAt: 1 },
      { id: 'reply', role: 'assistant', text: '请提供订单号', turnId: 'question', createdAt: 2 },
    ],
  }
  return buildTurns({ sessions: [session], tasks: [], events: [] })[0]
}
function receipt(phase: string, manual = false): EventRecord {
  return {
    id: phase,
    type: 'voice.playback',
    sessionId: 's',
    version: 1,
    tenantId: 'tenant',
    traceId: 'trace',
    time: 3,
    data: { turnId: 'question', messageId: 'reply', attemptId: 'attempt', phase, manual },
  }
}

test('失败和重听各保留一个终态，晚到的开始和其他会话或答复的事件不可改写', () => {
  const t = sample()
  t.events = [
    receipt('failed'),
    receipt('playing'),
    receipt('ended', true),
    receipt('playing', true),
    { ...receipt('ended'), sessionId: 'elsewhere' },
    { ...receipt('ended'), data: { ...receipt('ended').data, messageId: 'other', attemptId: '2' } },
    { ...receipt('ended'), data: { ...receipt('ended').data, turnId: 'other', attemptId: '3' } },
    receipt('toString'),
  ]
  assert.deepEqual(
    browserReceipts(t).map((x) => [x.phase, x.manual]),
    [
      ['failed', false],
      ['ended', true],
    ],
  )
  assert.equal(followUp(t).audio, '浏览器播放失败')
  t.events = [receipt('ended'), receipt('failed', true), { ...receipt('failed', true), type: 'tts.failed' }]
  assert.equal(followUp(t).audio, undefined)
  assert.equal(followUpSignals([t]).groups.find((x) => x.label === '播放异常')?.value, '0')
})

test('本轮优先跟进外部结果未明的任务，检索完成无引用独立计数', () => {
  const t = sample()
  function job(status: string, capabilityId: string): Task {
    return {
      id: status,
      status,
      capabilityId,
      input: {},
      attempts: 0,
      sessionId: 's',
      intentId: 'intent',
      createdAt: 0,
      updatedAt: 0,
    }
  }
  t.jobs = [
    job('completed', 'knowledge.query'),
    job('waiting_approval', 'order.cancel'),
    job('uncertain', 'order.refund'),
  ]
  assert.equal(followUp(t).job?.status, 'uncertain')
  assert.equal(followUp(t).tasks, 2)
  assert.deepEqual(
    followUpSignals([t])
      .groups.filter((x) => x.rows.length)
      .map((x) => x.label),
    ['任务待跟进', '知识未见引用'],
  )
  t.responses[0].source = { title: '规则', scope: 'tenant' }
  assert.ok(followUp(t).cited)
  t.responses[0].interrupted = true
  assert.equal(followUp(t).cited, false)
})

test('继承、控制、附和与未定稿轮次不进入跟进统计', () => {
  const t = sample()
  t.events = [receipt('failed')]
  const skipped = [
    { inherited: true },
    { phoneControl: true },
    { streaming: true },
    { caseInfo: { playbackPause: true } },
    { caseInfo: { backchannel: true } },
  ] as const
  const { groups, eligible } = followUpSignals([
    t,
    ...skipped.map((patch) => ({ ...t, input: { ...t.input, ...patch } })),
  ])
  assert.deepEqual(eligible, [t])
  assert.equal(groups.find((x) => x.label === '播放异常')?.value, '1')
})
