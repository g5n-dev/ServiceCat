import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseEvidence } from '../server/evidenceInput.ts'
import { assemble, compare } from '../server/evidenceLink.ts'
const inputs = (records: object[]) =>
  parseEvidence(JSON.stringify(records), { format: 'auto' }).rows.map((data) => ({ data }))
test('模型遥测可从多条日志拼合，失败、缺失、零 Token 分开统计', () => {
  const rows = inputs([
    { traceId: 'T1', modelCallId: 'R1', model: 'local', usage: { prompt_tokens: 21, completion_tokens: 0 } },
    { modelCallId: 'R1', llmDurationMs: 500, llmSuccess: false },
    { modelCallId: 'R2', model: 'second', llmDurationMs: 100, llmSuccess: true },
    { traceId: 'T3', responseMs: 30 },
  ])
  const built = assemble(undefined, 'model', rows, 'probe')
  assert.deepEqual(built.errors, [])
  assert.equal(built.added, 3)
  const report = compare(built.next)
  const metric = (name: string) => report.metrics.find((r) => r.key === name)?.a
  assert.equal(metric('modelLatencyMs')?.p95, 500)
  assert.equal(metric('modelLatencyMs')?.value, 300)
  assert.equal(metric('modelSuccess')?.value, 50)
  assert.equal(metric('inputTokens')?.value, 21)
  assert.equal(metric('outputTokens')?.n, 1)
  assert.equal(metric('outputTokens')?.value, 0)
  assert.equal(report.a.find((r) => r.data.traceId === 'T1')?.data.modelName, 'local')
})
test('采集拒绝负数或分数 Token，避免把缺失数据记成成功或 0 耗时', () => {
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => inputs([{ modelCallId: 'R', inputTokens: value }]))
  const run = assemble(undefined, 'model', inputs([{ traceId: 't', modelName: 'local' }]), 'api')
  assert.ok(
    compare(run.next)
      .metrics.filter((m) =>
        ['modelSuccess', 'modelLatencyMs', 'inputTokens', 'outputTokens'].includes(m.key),
      )
      .every((m) => m.a.n === 0),
  )
})
