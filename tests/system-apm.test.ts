import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EventRecord } from '../shared.ts'
import { recentCalls, callSummary } from '../systemApm.ts'
import { formatCount } from '../web/tokenText.ts'

function events() {
  let n = 0
  return (type: string, data: EventRecord['data'] = {}, extra: Partial<EventRecord> = {}): EventRecord => ({
    type,
    data,
    id: String(++n),
    time: 1000 + n,
    sessionId: 's',
    traceId: 't',
    intentId: 'i',
    tenantId: 'tenant',
    version: 1,
    ...extra,
  })
}
const model = { modelId: 'm', model: 'service-1' }
const standalone = { sessionId: '', intentId: undefined }

test('并行回执保留实际候选的用量，不占用首字、延时样本和成功率', () => {
  const event = events()
  const start = event('model.started', { ...model, candidateCount: 3 })
  const first = event('model.first_token', { durationMs: 70 })
  const receipt = event('model.completed', {
    modelId: 'unused',
    routeDisposition: 'discarded',
    durationMs: 15,
    totalTokens: 12,
  })
  const decision = event('model.arbitrated', {
    durationMs: 53,
    candidates: [{ id: 'chosen', name: 'winner', status: 'selected' }],
  })
  const result = event('model.completed', { modelId: 'chosen', durationMs: 96, totalTokens: 4 })
  const { calls } = recentCalls([start, first, receipt, decision, result])
  assert.deepEqual(
    calls.map((c) => [c.status, c.modelId, c.model, c.first, c.duration]),
    [
      ['success', 'chosen', 'winner', 70, 96],
      ['discarded', 'unused', '', undefined, undefined],
    ],
  )
  const report = callSummary(calls)
  assert.equal(report.counts.success, 1)
  assert.equal(report.counts.discarded, 1)
  assert.equal(report.duration.n, 1)
  assert.equal(report.duration.p50, 96)
  assert.equal(report.tokens.total, 16)
  assert.equal(callSummary([calls[1]]).successRate, null)
  const interrupted = recentCalls([
    start,
    receipt,
    decision,
    first,
    event('runtime.interrupted', { generation: true }),
  ])
  assert.equal(interrupted.calls.find((c) => c.status === 'interrupted')?.modelId, 'chosen')
  assert.equal(callSummary(interrupted.calls).successRate, null)
  const failed = recentCalls([start, receipt, event('model.failed', { modelId: 'other' })])
  assert.equal(failed.calls[0].model, '')
  assert.equal(callSummary(failed.calls).successRate, 0)
})

test('流式单次呼叫关联首字和终态，交错会话、分支、重试与同名配置互相独立', () => {
  const event = events()
  const calls = recentCalls([
    event('model.started', model),
    event('model.started', model, { sessionId: 'other' }),
    event('model.first_token', { durationMs: 41 }),
    event('model.started', model, { intentId: 'branch' }),
    event('model.first_token', { durationMs: 1 }, { sessionId: 'other' }),
    event('model.failed', { ...model, durationMs: 71, error: 'timeout', inputTokens: 999 }),
    event(
      'model.completed',
      { ...model, durationMs: 7, inputTokens: 3, outputTokens: 2 },
      { sessionId: 'other' },
    ),
    event('model.completed', { ...model, durationMs: 29 }, { intentId: 'branch' }),
    event('model.started', { ...model, model: 'service-2' }),
    event('model.completed', { ...model, model: 'service-2', durationMs: 0, totalTokens: 0 }),
  ]).calls
  assert.deepEqual(
    calls.map((c) => [c.event.id, c.status, c.first, c.duration]),
    [
      ['10', 'success', undefined, 0],
      ['8', 'success', undefined, 29],
      ['7', 'success', 1, 7],
      ['6', 'failed', 41, 71],
    ],
  )
  assert.notEqual(calls[0].variant, calls[1].variant)
  assert.equal(calls[3].usage, undefined)
  const summary = callSummary(calls)
  assert.equal(summary.successRate, 0.75)
  assert.deepEqual(summary.duration, { n: 4, p50: 7, p95: 71, p99: 71 })
  assert.deepEqual(summary.first, { n: 2, p50: 1, p95: 41, p99: 41 })
  assert.equal(summary.tokens.total, 5)
  assert.equal(summary.tokens.totals, 2)
})

test('打断和进程恢复按明确的原轮归属，排除无对应请求、沙盒和个人配对回执', () => {
  const event = events()
  const { calls, receipts } = recentCalls([
    event('message.received', { messageId: 'old' }),
    event('model.started', model),
    event('model.first_token', { durationMs: 55 }),
    event('message.user', { messageId: 'new' }, { traceId: 'new' }),
    event('model.started', model, { traceId: 'new' }),
    event('runtime.interrupted', { generation: true, turnId: 'old' }, { traceId: 'new' }),
    event('runtime.interrupted', { generation: false, turnId: 'new' }, { traceId: 'new' }),
    event('runtime.recovered', { generation: true, turnId: 'unknown' }, { traceId: 'new' }),
    event('runtime.recovered', { generation: true, turnId: 'old' }),
    event('model.simulated', model),
    event('model.completed', { ...model, sandbox: true, totalTokens: 8 }),
    event('model.completed', { personalPlan: true, scene: 'copilot', totalTokens: 80 }, standalone),
    event('model.started', model, { sessionId: 'other' }),
    event('runtime.recovered', { generation: true }, { sessionId: 'other' }),
  ])
  assert.equal(receipts, 1)
  assert.deepEqual(
    calls.map((c) => [c.event.id, c.status, c.first]),
    [
      ['13', 'interrupted', undefined],
      ['5', 'incomplete', undefined],
      ['2', 'interrupted', 55],
    ],
  )
  const summary = callSummary(calls)
  assert.equal(summary.successRate, null)
  assert.equal(summary.tokens.total, null)
  assert.equal(summary.duration.p95, undefined)
  assert.equal(summary.first.p95, 55)
})

test('保留窗口切掉起始事件后仍可查，来源、仅单侧、估算拆分、真实零和缺失值严格区分', () => {
  const event = events()
  const { calls } = recentCalls([
    event('model.first_token', { durationMs: 0 }),
    event('model.completed', { ...model, inputTokens: 0, outputTokens: 0 }),
    event(
      'model.completed',
      { ...model, source: 'prompt.preview', inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      standalone,
    ),
    event(
      'model.completed',
      { ...model, scene: 'evidence', inputTokens: 7, estimatedTokens: ['input'] },
      standalone,
    ),
    event(
      'model.completed',
      {
        ...model,
        scene: 'copilot',
        inputTokens: 2,
        outputTokens: 1,
        totalTokens: 3,
        estimatedTokens: ['input', 'output'],
      },
      standalone,
    ),
    event('model.completed', { ...model, totalTokens: 4 }, standalone),
  ])
  assert.deepEqual(
    calls.map((c) => c.scene),
    ['other', 'copilot', 'evidence', 'prompt', 'chat'],
  )
  assert.equal(calls[4].first, 0)
  assert.equal(formatCount(calls[4].usage, 'total'), '—')
  assert.equal(formatCount(calls[3].usage, 'total'), '0')
  assert.equal(formatCount(calls[1].usage, 'input'), '≈ 2')
  assert.equal(formatCount(calls[1].usage, 'total'), '3')
  assert.equal(formatCount(calls[2].usage, 'total'), '—')
  assert.equal(formatCount(calls[2].usage, 'output'), '—')
  const { tokens } = callSummary(calls)
  assert.equal(tokens.totals, 3)
  assert.equal(formatCount(tokens, 'total', tokens.totals < tokens.completed), '≥ ≈ 14')
  assert.equal(formatCount(tokens, 'input', tokens.inputs < tokens.completed), '≥ ≈ 9')
  assert.equal(formatCount(tokens, 'output', tokens.outputs < tokens.completed), '≥ ≈ 1')
})

test('分位采用实测最近秩，缺失与非法耗时不填零，不按事件时间反推服务耗时', () => {
  const event = events()
  const list = Array.from({ length: 100 }, (_, n) =>
    event('model.completed', { ...model, durationMs: 100 - n }, standalone),
  )
  for (const durationMs of [undefined, NaN, Infinity, -1, '55'])
    list.push(event('model.completed', { ...model, durationMs }, standalone))
  const { calls } = recentCalls(list)
  const summary = callSummary(calls)
  assert.equal(calls.length, 105)
  assert.deepEqual(summary.duration, { n: 100, p50: 50, p95: 95, p99: 99 })
  assert.equal(summary.first.p95, undefined)
  assert.equal(summary.tokens.input, null)
  assert.equal(summary.tokens.total, null)
})
