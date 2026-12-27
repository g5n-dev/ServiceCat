// Rule-only workload. Keep the real planner, checkpoints, response encoding,
// configuration transaction, audit journal and SQLite durability. HTTP,
// model calls, authorization and concurrent clients are measured separately.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formalPlanner, formalResult } from '../server/formalEvaluation.ts'
import { replayCheckpoint } from '../server/replayCheckpoint.ts'
import { openStore } from '../server/store.ts'
import { readTurnHistory } from '../server/turnHistory.ts'
import { latency } from './bench-stats.ts'

const rounds = Number(process.argv[2] ?? 20)
assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 200)
for (const [size, depth] of [
  [100, 40],
  [300, 2],
  [1000, 0],
]) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-formal-stages-'))
  const store = openStore(dir, false)
  try {
    const { state } = store
    state.sessions = []
    state.evaluations = []
    const requests = ['查订单', '申请退款', '取消订单', '查物流']
    const types = ['order.query', 'order.refund', 'order.cancel', 'logistics.query']
    for (let i = 0; i < size; i++) {
      const id = 'sample-' + i
      const order = 'SC' + String(20262000 + i)
      const text = depth ? order : requests[i % 4] + ' ' + order
      const expected = depth ? (i % 2 ? 'order.refund' : 'order.cancel') : types[i % 4]
      if (depth) {
        const history = Array.from(
          { length: depth - 2 },
          (_, n) => '营业时间 ' + String.fromCodePoint(0x4e00 + i * 40 + n),
        )
        history.push(i % 2 ? '申请退款' : '取消订单', '查物流 SC20260519', text)
        state.sessions.push({
          id,
          name: '',
          agentId: 'mia',
          channel: 'chat',
          status: 'active',
          createdAt: 1,
          updatedAt: 1,
          intents: [],
          messages: history.map((text, n) => ({ id: id + '-' + n, text, role: 'user', createdAt: n })),
        })
      }
      state.evaluations.push({
        id,
        agentId: 'mia',
        text,
        expected,
        ...(depth ? { origin: { kind: 'turn' as const, sessionId: id, messageId: id + '-' + depth } } : {}),
      })
    }
    store.save(true)
    const before = structuredClone(state.sessions)
    const metrics = {
      plan: [] as number[],
      response: [] as number[],
      commit: [] as number[],
      total: [] as number[],
    }
    // Node 22 installations can still run the wall-clock checks.
    const threadMs: number[] = []
    const cpu = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage : undefined
    let bytes = 0
    const signal = new AbortController().signal
    for (let i = -3; i < rounds; i++) {
      const usage = cpu?.()
      const start = performance.now()
      const planner = formalPlanner(state, {
        signal,
        checkpoint: replayCheckpoint(signal),
        knowledge: {
          version: 'fixture',
          current: () => true,
          search: () => [],
          promptFilter: () => assert.fail('model'),
        },
        readHistory: readTurnHistory,
      })
      const results = await planner.evaluate()
      const encoded = performance.now()
      const output = await formalResult(results, () =>
        store.commitConfig(() => {
          state.evaluations = results
          store.emit('config.evaluations.run', '')
        }),
      )
      const ready = performance.now()
      output.commit!()
      const end = performance.now()
      if (usage && cpu && i >= 0) {
        const elapsed = cpu(usage)
        threadMs.push((elapsed.user + elapsed.system) / 1000)
      }
      bytes = output.body.length
      assert.equal(results.length, size)
      assert.equal(output.body.toString(), JSON.stringify(results))
      results.forEach((row, index) => {
        assert.equal(row.id, 'sample-' + index)
        assert.ok(row.passed && row.actual === row.expected, JSON.stringify(row))
      })
      assert.equal(state.events.filter((e) => e.type === 'config.evaluations.run').length, i + 4)
      if (i < 0) continue
      metrics.plan.push(encoded - start)
      metrics.response.push(ready - encoded)
      metrics.commit.push(end - ready)
      metrics.total.push(end - start)
    }
    assert.deepEqual(state.sessions, before)
    assert.deepEqual(state.tasks, [])
    console.log(
      JSON.stringify({
        size,
        depth,
        bytes,
        rounds,
        ...(threadMs.length ? { thread: latency(threadMs) } : {}),
        metrics: Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, latency(v)])),
      }),
    )
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
