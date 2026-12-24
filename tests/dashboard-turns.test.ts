import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dashboardDefaults, dashboardFields } from '../dashboard.ts'
import { dashboardTurnMetrics } from '../dashboardTurns.ts'
import type { EventRecord, Message, Session } from '../shared.ts'
import { buildTurns } from '../turns.ts'
import { turnSignals } from '../turnSignals.ts'

const both = { voice: true, reuse: true }
const session = (messages: Message[]): Session => ({
  id: 'line',
  agentId: 'agent',
  name: 'line',
  channel: 'sim',
  status: 'ended',
  createdAt: 0,
  updatedAt: 30,
  messages,
  intents: [],
})
function input(id: string, createdAt: number, simDownlinkMs?: number, prepared = 0, reused = 0): Message {
  return {
    id,
    text: '',
    role: 'user',
    createdAt,
    caseInfo: {
      simDownlinkMs,
      dispatch: { prepared, reused, partial: 0, bound: 2, planMs: 1, direct: 1 },
    },
  }
}

test('运营和管理员可选轮次指标，默认布局不变且不构建轮次', () => {
  for (const role of ['operator', 'admin']) {
    const defaults = dashboardDefaults(role)
    for (const metric of ['tvoice', 'reuse'] as const) {
      assert.ok(dashboardFields(role).includes(metric))
      assert.ok(!defaults.metrics.includes(metric))
    }
  }
  const state = {
    events: [],
    tasks: [],
    get sessions(): Session[] {
      throw new Error('unexpected scan')
    },
  }
  dashboardTurnMetrics(state, 0, 30, { voice: false, reuse: false })
})

test('大盘按输入时间和所选会话取样，排除继承，按最近秩计算首帧并带上预取分母', () => {
  const messages: Message[] = [
    input('expired', 9, 999, 2, 2),
    { ...input('copy', 12, 999, 1, 1), inherited: true },
    input('future', 31, 999, 1, 1),
    input('invalid', 13, -1),
    input('event', 30, undefined, 2),
    ...Array.from({ length: 19 }, (_, i) => input('t' + i, 10 + i, i, i === 0 ? 2 : 0, i === 0 ? 2 : 0)),
  ]
  const event: EventRecord = {
    id: 'downlink',
    tenantId: 't',
    sessionId: 'line',
    traceId: 'trace',
    version: 1,
    time: 30,
    type: 'sim.downlink',
    data: { turnId: 'event', latencyMs: 500 },
  }
  const state = {
    sessions: [session(messages)],
    tasks: [],
    events: [{ ...event, sessionId: 'other', data: { turnId: 'event', latencyMs: 1 } }, event],
  }
  const { tvoice, reuse } = dashboardTurnMetrics(state, 10, 30, both)
  assert.equal(tvoice.value, '18 ms')
  assert.equal(tvoice.note, 'n = 20')
  assert.deepEqual(tvoice.scope.ids, ['event', ...Array.from({ length: 19 }, (_, i) => 't' + (18 - i))])
  assert.equal(reuse.value, '50.0%')
  assert.equal(reuse.note, '1 / 2')
  assert.deepEqual(reuse.scope.ids, ['event', 't0'])
  for (const { scope, value } of [tvoice, reuse]) {
    const source = buildTurns(state).filter((t) => scope.ids.includes(t.input.id))
    assert.equal(turnSignals(source, scope.panel).find((s) => s.label === scope.metric)?.value, value)
  }
})

test('大盘无实测首帧或只有外部预绑定时，空样本不显示为 0', () => {
  const cards = dashboardTurnMetrics(
    { sessions: [session([input('x', 1)])], events: [], tasks: [] },
    0,
    30,
    both,
  )
  for (const card of Object.values(cards)) {
    assert.equal(card.value, '—')
    assert.deepEqual(card.scope.ids, [])
  }
})
