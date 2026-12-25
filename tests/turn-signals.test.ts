import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildTurns, type Turn } from '../turns.ts'
import { turnSignals, downlink } from '../turnSignals.ts'
import type { Session, EventRecord } from '../shared.ts'

function samples() {
  const session: Session = {
    id: 's',
    agentId: 'a',
    channel: 'sim',
    name: 'line',
    status: 'ended',
    createdAt: 0,
    updatedAt: 99,
    intents: [],
    messages: [
      { role: 'user', text: 'first', id: 'a', createdAt: 1, caseInfo: { latency: 71 } },
      { role: 'user', text: 'second', id: 'b', createdAt: 2, caseInfo: { simDownlinkMs: 0 } },
      { role: 'user', text: 'third', id: 'c', createdAt: 3 },
    ],
  }
  function event(turnId: string, latencyMs: number): EventRecord {
    return {
      id: turnId + latencyMs,
      sessionId: 's',
      traceId: 'right-now',
      tenantId: 't',
      version: 1,
      type: 'sim.downlink',
      time: 33,
      data: { turnId, latencyMs },
    }
  }
  return buildTurns({
    sessions: [session],
    tasks: [],
    events: [event('a', 500), event('a', 900), event('c', -1)],
  })
}
test('Tvoice 按原轮次取首帧，保留零值，丢弃缺失和无效耗时，分位数可追溯', () => {
  const turns = samples()
  assert.deepEqual(turns.map(downlink), [undefined, 0, 500])
  const [median, p95, queue] = turnSignals(turns, 'voice')
  assert.equal(median.value, '0 ms')
  assert.equal(p95.value, '500 ms')
  assert.equal(p95.range, '2 / 3')
  assert.deepEqual(
    p95.rows.map((t) => t.input.id),
    ['a', 'b'],
  )
  assert.equal(queue.value, '—')
  assert.equal(turnSignals([], 'overview')[3].value, '—')
})
test('预取复用率按轮去重，排除只预绑定的外部能力；未结束的回复不进入问题待复核', () => {
  const turns = samples()
  function mark(t: Turn, prepared: number, reused: number) {
    t.input.caseInfo = { dispatch: { prepared, reused, partial: 0, bound: 1, direct: 1, planMs: 1 } }
  }
  mark(turns[0], 2, 1)
  mark(turns[1], 0, 0)
  mark(turns[2], 1, 0)
  turns[2].latency = undefined
  const results = turnSignals(turns, 'execution')
  const reuse = results.find((s) => s.label === '预取复用率')!
  assert.equal(reuse.value, '50.0%')
  assert.deepEqual(reuse.rows, [turns[0]])
  turns[0].input.streaming = true
  turns[1].review = { at: 1, by: 'admin' }
  const stats = turnSignals(turns, 'overview')
  assert.equal(stats[3].range, '1 / 2')
  assert.deepEqual(stats[4].rows, [turns[2]])
})
