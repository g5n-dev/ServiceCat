import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CustomMetric, EvidenceRow, EvidenceReport, Summary } from '../evidence.ts'
import { edits, normalized } from '../evidenceMetrics.ts'
import { assemble, compare } from '../server/evidenceLink.ts'

function batch(rows: EvidenceRow[], run = 'A', custom: CustomMetric[] = []) {
  const input = rows.map((data) => ({ data }))
  const result = assemble(undefined, run, input, 'fixture', custom)
  assert.deepEqual(result.errors, [])
  return result.next
}

function metric(report: EvidenceReport, key: string) {
  const result = report.metrics.filter((m) => m.key === key)
  assert.equal(result.length, 1, key)
  return result[0]
}

function reading(actual: Summary, n: number, expected?: number) {
  assert.equal(actual.n, n)
  if (expected === undefined) assert.deepEqual(actual, { n: 0 })
  else assert.ok(Math.abs(actual.value! - expected) < 1e-9, actual.value + ' != ' + expected)
}

// Deliberately independent reference implementation using Unicode code points.
function distance(a: string, b: string) {
  const columns = [...b]
  let row = Array.from({ length: columns.length + 1 }, (_, j) => j)
  for (const ch of a) {
    const next = [row[0] + 1]
    for (const [j, other] of columns.entries()) {
      next.push(Math.min(row[j + 1] + 1, next[j] + 1, row[j] + Number(ch !== other)))
    }
    row = next
  }
  return row[columns.length]
}

test('位并行编辑距离与短串动态规划一致，覆盖空串、重复字符、代理对和超过 64 位的模式', () => {
  const words = ['']
  let level = ['']
  for (let n = 1; n <= 4; n++) {
    level = level.flatMap((prefix) => ['a', '好', '🐈'].map((c) => prefix + c))
    words.push(...level)
  }
  words.push('🐈好a'.repeat(30), '好a🐈'.repeat(29))
  for (const ref of words) {
    for (const text of words) assert.equal(edits(ref, text), distance(ref, text), JSON.stringify([ref, text]))
  }
})

test('CER 按参考字数加权，规范化全角及标点，零长度参考不给分，插入错误可超过 100%', () => {
  const report = compare(
    batch([
      { sampleId: 's1', reference: '好', transcript: '错' },
      { sampleId: 's2', reference: 'ＡbＣ，123 45🐈！', transcript: 'abc12345🐈' },
      { sampleId: 's3', reference: '，。', transcript: '多余' },
      { sampleId: 's4', reference: '只有人工转写' },
      { sampleId: 's5', transcript: '只有识别结果' },
    ]),
  )
  reading(metric(report, 'cer').a, 2, 10)
  const inserted = compare(batch([{ sampleId: 's1', reference: '好', transcript: '好好好好' }]))
  reading(metric(inserted, 'cer').a, 1, 300)
})

test('证据不足保留空值，反向时间无效，端到端可为负，零耗时与业务失败有效', () => {
  const report = compare(
    batch([
      { sampleId: 's1', userEndMs: 450, asrFinalMs: 400, playStartMs: 300, ttsStartMs: 290 },
      { sampleId: 's2', asrLatencyMs: 0, success: false, intent: '核对订单' },
      { sampleId: 's3', reference: '你好', expectedIntent: '问候', expectedInterrupt: false, stopMs: 100 },
    ]),
  )
  for (const key of [
    'voice.durationMs',
    'gap',
    'transcript',
    'cer',
    'intent',
    'primary',
    'interruptLatencyMs',
    'falseAlarm',
  ]) {
    reading(metric(report, key).a, 0)
  }
  reading(metric(report, 'success').a, 1, 0)
  reading(metric(report, 'asrLatencyMs').a, 1, 0)
  reading(metric(report, 'playStartMs').a, 1, -150)
  reading(metric(report, 'synthesisDelay').a, 1, 10)
  for (const m of report.metrics) {
    reading(m.b, 0)
    reading(m.pairedA, 0)
    reading(m.pairedB, 0)
  }
})

test('跨批次按可信标识配对，每个指标仅比较双方都有的证据，单独相似文本或同会话不自动配对', () => {
  const a = batch([
    { sampleId: 's', responseMs: 200 },
    { sessionId: 'h', turnId: '1', responseMs: 900 },
    { traceId: 't', responseMs: 400 },
    { audioId: 'a', responseMs: 600 },
    { sessionId: 'h', turnId: '2', responseMs: 5000, transcript: '同样的问候' },
  ])
  const b = batch(
    [
      { sessionId: 'h', turnId: '3', responseMs: 9000, transcript: '同样的问候' },
      { traceId: 't', responseMs: 100 },
      { audioId: 'a', responseMs: 200 },
      { sessionId: 'h', turnId: '1', success: true },
      { sampleId: 's', responseMs: 300 },
    ],
    'B',
  )
  const report = compare(a, b)
  const pairs = report.matches.map((m) => [
    a.samples.findIndex((s) => s.id === m.a),
    b.samples.findIndex((s) => s.id === m.b),
  ])
  assert.deepEqual(pairs.sort(), [
    [0, 4],
    [1, 3],
    [2, 1],
    [3, 2],
  ])
  assert.ok(report.advice.some((p) => p.a === a.samples[4].id && p.b === b.samples[0].id))
  const m = metric(report, 'responseMs')
  reading(m.a, 5, 1420)
  reading(m.b, 4, 2400)
  reading(m.pairedA, 3, 400)
  reading(m.pairedB, 3, 200)
  assert.equal(m.pairedA.p95, 600)
  assert.equal(m.pairedB.p95, 300)
  const ambiguous = compare(batch([{ sampleId: 's', traceId: 't', responseMs: 100 }]), b)
  assert.equal(ambiguous.matches.length, 0)
})

test('人工标签冲突仅剔除对应的配对指标，保留各批整体指标及无冲突的同一轮观测', () => {
  const a = batch([
    { sampleId: 's1', reference: '退款', transcript: '退款', responseMs: 600 },
    { sampleId: 's2', reference: '查询', transcript: '茶询', responseMs: 400 },
  ])
  const b = batch(
    [
      { sampleId: 's2', reference: '查询', transcript: '查询', responseMs: 200 },
      { sampleId: 's1', reference: '换货', transcript: '换货', responseMs: 800 },
    ],
    'B',
  )
  const report = compare(a, b)
  const cer = metric(report, 'cer')
  assert.equal(cer.conflicts, 1)
  reading(cer.a, 2, 25)
  reading(cer.b, 2, 0)
  reading(cer.pairedA, 1, 50)
  reading(cer.pairedB, 1, 0)
  assert.equal(metric(report, 'transcript').conflicts, 1)
  const time = metric(report, 'responseMs')
  assert.equal(time.conflicts, 0)
  reading(time.pairedA, 2, 500)
  reading(time.pairedB, 2, 500)
})

test('文字和序列的格式差异不构成人工标签冲突，实际得分采用相同规则', () => {
  const observed = {
    sampleId: 's1',
    transcript: '查询ab',
    reply: '退款-1.50元',
    intent: 'query,refund',
    tool: 'lookup,refund',
    ivrPath: '1,2',
    interrupted: false,
  }
  const a = batch([
    {
      ...observed,
      reference: '查询 ＡＢ！',
      expectedReply: '退款 −１．５０ 元。',
      expectedIntent: 'QUERY → refund',
      expectedTool: 'Lookup，refund',
      expectedIvrPath: '１；２',
      expectedInterrupt: false,
    },
  ])
  const b = batch(
    [
      {
        ...observed,
        reference: observed.transcript,
        expectedReply: observed.reply,
        expectedIntent: observed.intent,
        expectedTool: observed.tool,
        expectedIvrPath: observed.ivrPath,
        expectedInterrupt: true,
      },
    ],
    'B',
  )
  const report = compare(a, b)
  for (const key of ['transcript', 'cer', 'reply', 'primary', 'intent', 'tool', 'ivrPath']) {
    const m = metric(report, key)
    assert.equal(m.conflicts, 0, key)
    reading(m.pairedA, 1, key === 'cer' ? 0 : 100)
    reading(m.pairedB, 1, key === 'cer' ? 0 : 100)
  }
  const accuracy = metric(report, 'interruptAccuracy')
  assert.equal(accuracy.conflicts, 1)
  reading(accuracy.pairedA, 0)
  reading(accuracy.pairedB, 0)
  reading(metric(report, 'interrupted').pairedA, 1, 0)
})

test('小数点、正负号会改变业务含义，必须计入整句、CER、回复匹配及冲突判断', () => {
  assert.equal(normalized('（−．５， ＋１．２５、 － ２０）'), '-.5+1.25-20')
  const expected = ['1.50', '-5', '+5', '-.5']
  const observed = ['150', '5', '-5', '.5']
  const rows = (labels: string[]) =>
    labels.map((label, i) => ({
      sampleId: String(i),
      reference: label,
      transcript: observed[i],
      expectedReply: label,
      reply: observed[i],
    }))
  const report = compare(batch(rows(expected)), batch(rows(observed), 'B'))
  for (const key of ['transcript', 'cer', 'reply']) {
    const m = metric(report, key)
    reading(m.a, 4, key === 'cer' ? 400 / 11 : 0)
    reading(m.pairedA, 0)
    reading(m.pairedB, 0)
    assert.equal(m.conflicts, 4)
  }
})

test('首意图和整段意图单独计分，执行序列不能乱序，任务成功不推断业务成功', () => {
  const report = compare(
    batch([
      {
        sampleId: 's1',
        intent: '下单 | 服务',
        expectedIntent: '下单、退款',
        tool: '查单，退款',
        expectedTool: '退款、查单',
        taskSuccess: true,
      },
      {
        sampleId: 's2',
        intent: '下单、退款',
        expectedIntent: '下单 → 退款',
        tool: '查单',
        expectedTool: '查单',
      },
      { sampleId: 's3', intent: '咨询' },
    ]),
  )
  reading(metric(report, 'primary').a, 2, 100)
  reading(metric(report, 'intent').a, 2, 50)
  reading(metric(report, 'intentCount').a, 3, 5 / 3)
  reading(metric(report, 'tool').a, 2, 50)
  reading(metric(report, 'taskSuccess').a, 1, 100)
  reading(metric(report, 'success').a, 0)
})

test('毫秒 P95 取排序后向上取整的秩，仅采用有效观测，直接上报的耗时优先', () => {
  const rows: EvidenceRow[] = Array.from({ length: 19 }, (_, i) => ({
    sampleId: String(i),
    userEndMs: 10,
    asrFinalMs: 29 - i,
  }))
  rows.push({ sampleId: 'direct', userEndMs: 10, asrFinalMs: 11, asrLatencyMs: 1000 })
  rows.push({ sampleId: 'missing', userEndMs: 10 })
  const latency = metric(compare(batch(rows)), 'asrLatencyMs').a
  reading(latency, 20, (190 + 1000) / 20)
  assert.equal(latency.p95, 19)
})

test('漏打断只统计预期打断，误打断只统计预期不打断，未标注样本只计实际打断率', () => {
  const labels = [
    [true, true],
    [true, false],
    [false, true],
    [false, false],
    [false, false],
    [false, false],
    [undefined, true],
    [true, undefined],
  ]
  const report = compare(
    batch(
      labels.map(([expectedInterrupt, interrupted], i) => ({
        sampleId: String(i),
        expectedInterrupt,
        interrupted,
      })),
    ),
  )
  reading(metric(report, 'miss').a, 2, 50)
  reading(metric(report, 'falseAlarm').a, 4, 25)
  reading(metric(report, 'interruptAccuracy').a, 6, 400 / 6)
  reading(metric(report, 'interrupted').a, 7, 300 / 7)
})

test('IVR 路径保序、兼容多种分隔符，导航耗时与放弃转人工各自独立', () => {
  const report = compare(
    batch([
      {
        sampleId: 's1',
        ivrPath: '1 → ２ > 0',
        expectedIvrPath: '1,2,0',
        ivrStartMs: 0,
        ivrEndMs: 250,
        ivrAbandoned: false,
        transferred: true,
      },
      {
        sampleId: 's2',
        ivrPath: '1、0',
        expectedIvrPath: '0|1',
        ivrStartMs: 300,
        ivrEndMs: 100,
        ivrAbandoned: true,
      },
      { sampleId: 's3', expectedIvrPath: '0' },
    ]),
  )
  reading(metric(report, 'ivrPath').a, 2, 50)
  reading(metric(report, 'ivrDepth').a, 2, 2.5)
  reading(metric(report, 'ivrEndMs').a, 1, 250)
  reading(metric(report, 'ivrAbandoned').a, 2, 50)
  reading(metric(report, 'transferred').a, 1, 100)
})

test('指标 key 全表唯一，自定义同名键与内建隔离，不允许单位、层级或方向冲突', () => {
  const def: CustomMetric = { key: 'cer', column: 'raw', layer: '外部', unit: 'dB', direction: 'higher' }
  const rows = [
    { sampleId: 's1', custom: { cer: 0 } },
    { sampleId: 's2', custom: { cer: -4 } },
  ]
  const a = batch(rows, 'A', [def])
  const b = batch([{ sampleId: 's1', custom: { cer: 2 } }], 'B', [def])
  const report = compare(a, b)
  const keys = report.metrics.map((m) => m.key)
  assert.deepEqual(
    keys.filter((key, i) => keys.indexOf(key) !== i),
    [],
  )
  const custom = metric(report, 'custom.cer')
  reading(custom.a, 2, -2)
  reading(custom.pairedA, 1, 0)
  reading(custom.pairedB, 1, 2)
  reading(metric(report, 'cer').a, 0)
  for (const update of [{ unit: 'ms' }, { layer: '其他' }, { direction: 'lower' as const }]) {
    const other = batch(rows, 'B', [{ ...def, ...update }])
    assert.throws(() => compare(a, other), /同名自定义指标/)
  }
})
