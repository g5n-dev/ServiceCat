import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EvidenceReport, EvidenceRun, EvidenceRow, Sample } from '../evidence.ts'
import { align, assemble, compare } from '../server/evidenceLink.ts'
import { environment } from './httpFixture.ts'

function append(rows: EvidenceRow[], prior?: EvidenceRun, source = 'sdk') {
  return assemble(
    prior,
    prior?.run ?? 'A',
    rows.map((data) => ({ data })),
    source,
  )
}
function sample(id: string, data: EvidenceRow): Sample {
  return { id, sources: ['test'], data }
}

test('来自不同系统的标识可逐项补齐和重放，无观测的未知事件不可充当成功重试', () => {
  const first = append([{ traceId: 'chain', sessionId: 'S', userStartMs: 0 }]).next
  const next = append(
    [
      { traceId: 'chain', turnId: 'T', sampleId: 'sample' },
      { sessionId: 'S', turnId: 'T', userEndMs: 100 },
    ],
    first,
    'probe',
  )
  assert.deepEqual(next.errors, [])
  assert.equal(next.updated, 2)
  assert.equal(next.next.samples.length, 1)
  const row = { sampleId: 'sample', audioId: 'audio', expectedInterrupt: false, custom: { volume: -10 } }
  const third = append([row], next.next, 'sidecar').next
  assert.deepEqual(third.samples[0].sources, ['sdk', 'probe', 'sidecar'])
  assert.equal(third.samples[0].id, first.samples[0].id)
  assert.equal(third.samples[0].data.expectedInterrupt, false)
  assert.equal(third.samples[0].data.userStartMs, 0)
  const again = append([row], third, 'sidecar')
  assert.equal(again.unchanged, 1)
  assert.deepEqual(again.next, third)
  const unknown = append([{ traceId: 'chain', event: 'local.unmapped', timestamp: 2 }], third, 'sidecar')
  assert.match(unknown.errors[0], /未识别有效观测值/)
  assert.equal(unknown.unchanged, 0)
  assert.deepEqual(unknown.next, third)
})

test('分开到达的会话号和轮次号合成后不能占用另一条样本的键，提交顺序和切包无关', () => {
  for (const [first, second] of [
    [{ sessionId: 's' }, { turnId: 't' }],
    [{ turnId: 't' }, { sessionId: 's' }],
  ]) {
    const initial = [
      { sampleId: 'a', ...first, reply: 'A' },
      { sampleId: 'b', sessionId: 's', turnId: 't', reply: 'B' },
    ]
    const collision = { sampleId: 'a', ...second, expectedReply: 'A' }
    for (const rows of [initial, [...initial].reverse()]) {
      const prior = append(rows).next
      const rejected = append([collision], prior, 'sidecar')
      assert.match(rejected.errors[0], /多个样本/)
      assert.deepEqual(rejected.next, prior)
      assert.equal(rejected.updated, 0)
      const joint = append([...rows, collision, { sessionId: 's', turnId: 't', success: true }])
      assert.equal(joint.errors.length, 1)
      assert.equal(joint.next.samples.find((s) => s.data.success)?.data.sampleId, 'b')
      assert.equal(joint.next.samples.find((s) => s.data.sampleId === 'a')?.data.expectedReply, undefined)
    }
  }
})

test('历史重复键不靠最后一行决定归属，交叉命中和对端歧义均不得自动匹配', () => {
  const old = append([
    { sampleId: 'a', reply: 'first' },
    { sampleId: 'b', reply: 'second' },
  ]).next
  for (const s of old.samples) s.data.traceId = 'duplicated'
  for (const samples of [old.samples, [...old.samples].reverse()]) {
    const history = { ...old, samples }
    for (const fragment of [
      { traceId: 'duplicated', success: true },
      { traceId: 'duplicated', sampleId: 'a', success: true },
    ]) {
      const attempt = append([fragment], history)
      assert.match(attempt.errors[0], /不同样本/)
      assert.deepEqual(attempt.next, history)
      assert.deepEqual(align(samples, [sample('rhs', fragment)]), [])
      assert.deepEqual(align([sample('lhs', fragment)], samples), [])
    }
  }
  const left = [sample('one', { traceId: '1', audioId: '2' }), sample('two', { traceId: '3' })]
  const right = [sample('east', { traceId: '1' }), sample('west', { audioId: '2', traceId: '3' })]
  assert.deepEqual(align(left, right), [])
  assert.deepEqual(align(right, left), [])
  assert.deepEqual(
    align(
      [sample('x', { sampleId: 'A', audioId: 'same' })],
      [sample('y', { sampleId: 'B', audioId: 'same' })],
    ),
    [],
  )
})

test('字段、关联及自定义指标任一冲突均不污染已有值或预览索引', () => {
  const before = append([
    { sampleId: 'a', reply: 'A', custom: { score: 0 } },
    { traceId: 'b', reply: 'B' },
  ]).next
  for (const row of [
    { sampleId: 'a', traceId: 'b', reply: 'A' },
    { sampleId: 'a', traceId: 'other', reply: 'changed' },
    { sampleId: 'a', traceId: 'third', custom: { newValue: 1, score: 10 } },
  ]) {
    const result = append([row], before, 'probe')
    assert.ok(result.errors.length)
    assert.deepEqual(result.next, before)
    assert.equal(result.updated, 0)
  }
})

test('原话相似只产生候选，不给 ASR 指标打分，也不自动建立对应关系', () => {
  const a = append([{ sampleId: 'a', userText: '帮我查询快递' }]).next
  const b = append([{ sampleId: 'b', userText: '帮我查询快递', transcript: '帮我查询快递' }]).next
  const report = compare(a, b)
  assert.equal(report.advice[0].similarity, 100)
  assert.equal(report.matches.length, 0)
  assert.equal(report.metrics.find((m) => m.key === 'cer')?.b.n, 0)
})

test('人工确认保持一对一，重启及追加新标识后仍可见，撤销后才能替换成自动关联', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const send = (run: string, rows: EvidenceRow[]) => admin.call('/evidence/import', { run, rows })
  const report = (): Promise<EvidenceReport> => admin.call('/evidence/report?run=A&other=B')
  await send('A', [{ traceId: 'a', responseMs: 100 }])
  await send('B', [
    { traceId: 'b', responseMs: 200 },
    { sampleId: 's', responseMs: 500 },
  ])
  const initial = await report()
  const link = {
    a: initial.a[0].id,
    b: initial.b[0].id,
    run: 'A',
    other: 'B',
    revA: initial.run.revision,
    revB: initial.other!.revision,
  }
  await admin.call('/evidence/link', link)
  await admin.call('/evidence/link', { ...link, b: initial.b[1].id }, 400)
  await send('A', [{ traceId: 'a', sampleId: 's' }])
  await reopenWorkspace()
  const current = await report()
  assert.deepEqual(current.matches, [{ a: link.a, b: link.b, reason: '人工确认' }])
  assert.equal(current.metrics.find((m) => m.key === 'responseMs')?.pairedB.value, 200)
  const reverse = await admin.call('/evidence/report?run=B&other=A')
  assert.deepEqual(reverse.matches, [{ a: link.b, b: link.a, reason: '人工确认' }])
  await admin.call('/evidence/link', { ...link, remove: true }, 400)
  const after: EvidenceReport = await admin.call('/evidence/link', {
    ...link,
    revA: current.run.revision,
    remove: true,
  })
  assert.deepEqual(after.matches, [{ a: link.a, b: initial.b[1].id, reason: 'sampleId' }])
  assert.equal(after.metrics.find((m) => m.key === 'responseMs')?.pairedB.value, 500)
})
