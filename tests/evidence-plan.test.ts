import { test } from 'node:test'
import assert from 'node:assert/strict'
import { environment } from './httpFixture.ts'
import type { EvidenceReport, EvidencePreview } from '../evidence.ts'
import { createEvidenceClient } from '../sdk/evidence.mjs'

const preview = '/evidence/preview'
const save = '/evidence/import'
test('扫描 SDK 封装按全批次生成指标，未配对的观察和标注不制造正确率', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const agent = await account('agent')
  const rows = [
    { sampleId: 's1', transcript: '您好', interrupted: false },
    { sampleId: 's2', reference: '您好' },
    { sampleId: 's3', intent: 'order.query' },
    { sampleId: 's4', ivrPath: ['1', '2'], expectedIvrPath: ['1', '2'] },
    { sampleId: 's5', interruptLatencyMs: 0 },
    { sampleId: 's6', reply: '此句不应出现在方案', expectedReply: 'ok' },
  ]
  const input = {
    run: 'version-a',
    content: JSON.stringify({ version: 1, run: 'external', source: 'sdk', rows }),
  }
  await agent.call(preview, input, 403)
  const scan: EvidencePreview = await operator.call(preview, input)
  assert.deepEqual(scan.errors, [])
  assert.equal(scan.rows.length, 5)
  assert.equal(scan.plan?.samples, 6)
  assert.ok(scan.plan)
  assert.ok(scan.plan.metrics.some((m) => m.key === 'reply' && m.n === 1))
  assert.ok(scan.plan.metrics.some((m) => m.key === 'ivrPath' && m.n === 1))
  assert.ok(scan.plan.metrics.some((m) => m.key === 'interruptLatencyMs' && m.n === 1))
  assert.ok(
    !scan.plan.metrics.some((m) => m.key === 'cer' || m.key === 'primary' || m.key === 'interruptAccuracy'),
  )
  assert.deepEqual(scan.plan.missing.map((m) => m.field).sort(), [
    'expectedIntent',
    'expectedInterrupt',
    'reference',
    'transcript',
  ])
  assert.doesNotMatch(JSON.stringify(scan.plan), /此句不应出现在方案/)
  assert.equal((await admin.call('/evidence')).runs.length, 0)
  const { report }: { report: EvidenceReport } = await operator.call(save, {
    ...input,
    previewRevision: scan.previewRevision,
  })
  assert.deepEqual(
    scan.plan.metrics,
    report.metrics
      .filter((m) => m.a.n)
      .map(({ key, layer, name, grade, a }) => ({ key, layer, name, grade, n: a.n })),
  )
  assert.equal(report.run.run, input.run)
})

test('日志按链路补齐 SDK 观测可升级评测，冲突或旧预览不会提交', async (t) => {
  const { admin } = await environment(t)
  const { url: baseUrl } = await admin.call('/evidence')
  const { key: token } = await admin.call('/evidence/key', { action: 'rotate' })
  const client = createEvidenceClient({ baseUrl, run: 'flow', token })
  const first = await client.probe({
    sampleId: 'q',
    traceId: 'T',
    userEndMs: 100,
    reference: '查单',
    expectedIntent: 'order.query',
  })
  assert.deepEqual(first.report, { run: 'flow' })
  const input = {
    run: 'flow',
    content: [
      'INFO {"traceId":"T","event":"asr.final","ts":160,"value":"查单"}',
      'INFO {"traceId":"T","event":"intent.matched","ts":210,"value":"order.query"}',
    ].join('\n'),
  }
  const scan: EvidencePreview = await admin.call(preview, input)
  assert.deepEqual(scan.errors, [])
  assert.equal(scan.plan?.samples, 1)
  assert.deepEqual(scan.plan?.missing, [])
  for (const key of ['asrLatencyMs', 'cer', 'primary'])
    assert.ok(
      scan.plan?.metrics.some((m) => m.key === key && m.n === 1),
      key,
    )
  await client.probe({ traceId: 'T', sampleId: 'q', interrupted: false })
  await admin.call(save, { ...input, previewRevision: scan.previewRevision }, 409)
  const conflict = await admin.call(preview, { run: 'flow', rows: [{ traceId: 'T', interrupted: true }] })
  assert.ok(conflict.errors.length)
  assert.equal(conflict.plan, undefined)
  const current: EvidenceReport = await admin.call('/evidence/report?run=flow')
  assert.equal(current.a[0].data.transcript, undefined)
})
