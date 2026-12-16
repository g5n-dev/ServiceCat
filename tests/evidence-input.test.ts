import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fields, type EvidenceProfile } from '../evidence.ts'
import { parseEvidence } from '../server/evidenceInput.ts'

const parse = (content: string, config: Partial<EvidenceProfile> = {}) =>
  parseEvidence(content, { format: 'auto', ...config })
test('CSV 和 TSV 解析保留 BOM 后首列、引号、换行、前置零、0 与 false', () => {
  const csv = parse(
    '\uFEFF样本 ID,会话编号,标准文本,ASR 识别文本,是否打断,用户起音,业务是否成功,外部备注\r\n0001,会话2,"订单,查询","双引号""好""\r\n续行",否,0,0,仅外部可见\r\n',
  )
  assert.equal(csv.format, 'csv')
  assert.deepEqual(csv.rows, [
    {
      sampleId: '0001',
      sessionId: '会话2',
      reference: '订单,查询',
      transcript: '双引号"好"\n续行',
      interrupted: false,
      userStartMs: 0,
      success: false,
    },
  ])
  assert.deepEqual(csv.ignored, ['外部备注'])
  assert.equal(csv.columnTypes['外部备注'], 'string')
  assert.ok(!JSON.stringify(csv).includes('仅外部可见'))
  const tab = parse('sample_id\tuser_end_ms\tfirstTokenMs\n1\t1.25\t3', { unit: 's' })
  assert.equal(tab.format, 'tsv')
  assert.deepEqual(tab.rows, [{ sampleId: '1', userEndMs: 1250, firstTokenMs: 3000 }])
  assert.equal(
    parse('id^文案\nx^回答', { delimiter: '^', mapping: { sampleId: 'id', reply: '文案' } }).rows[0].reply,
    '回答',
  )
})

test('嵌套行路径、手动映射和扩展指标可组合；秒单位不影响扩展数值', () => {
  const custom = [
    { key: 'snr', column: 'measure.snr', unit: 'dB', layer: '音频', direction: 'higher' as const },
  ]
  const report = parse(
    JSON.stringify({
      batches: [
        {
          rows: [
            {
              session_id: 12,
              row: { id: 'a-1' },
              asr: { text: '自动识别' },
              spoken: '选中',
              measure: { snr: -3.5 },
              intents: ['订单', '取消'],
              ivr_path: [1, 3, 0],
              ivrEnd: 4,
              transferred: '是',
              taskSuccess: true,
              tool: 'cancel',
              expectedTool: 'cancel',
              x: null,
            },
            { row: { id: 'a-2' }, x: '值' },
          ],
        },
      ],
    }),
    {
      path: '$.batches[0].rows',
      unit: 's',
      custom,
      mapping: { sampleId: 'row.id', transcript: 'spoken', sessionId: '' },
    },
  )
  assert.deepEqual(report.rows, [
    {
      sampleId: 'a-1',
      transcript: '选中',
      intent: '订单,取消',
      ivrPath: '1,3,0',
      ivrEndMs: 4000,
      transferred: true,
      taskSuccess: true,
      tool: 'cancel',
      expectedTool: 'cancel',
      custom: { snr: -3.5 },
    },
    { sampleId: 'a-2' },
  ])
  assert.deepEqual(report.ignored, ['session_id', 'asr.text', 'x'])
  assert.equal(report.columnTypes.x, 'mixed')
  assert.equal(report.columnTypes['measure.snr'], 'number')
  assert.equal(report.columnTypes.intents, 'array')
  assert.equal(report.columnTypes.taskSuccess, 'boolean')
  assert.equal(report.mapping.sessionId, undefined)
  assert.equal(report.mapping.transcript, 'spoken')
})

test('JSONL 支持日志前缀、阶段时间、结果值及事件覆盖，未知事件不伪造阶段', () => {
  const logs = [
    '[worker] INFO {"trace_id":"L1","event":"user.end","ts":1.25}',
    'DEBUG {"trace_id":"L1","event":"asr.final","ts":1.5,"value":"查账单"}',
    '{"trace_id":"L1","event":"intent.recognized","ts":1.6,"value":["query","pay"]}',
    '{"trace_id":"L1","event":"model.first_token","ts":2}',
    '{"trace_id":"L1","event":"speaker.on","ts":2.5}',
    '{"trace_id":"L1","event":"other","ts":3}',
  ].join('\r\n')
  const { rows, format, ignored } = parse(logs, { unit: 's', events: { 'speaker.on': 'playStartMs' } })
  assert.equal(format, 'jsonl')
  assert.deepEqual(ignored, [])
  assert.equal(rows[0].userEndMs, 1250)
  assert.equal(rows[1].asrFinalMs, 1500)
  assert.equal(rows[1].transcript, '查账单')
  assert.equal(rows[2].intent, 'query,pay')
  assert.equal(rows[2].intentMs, 1600)
  assert.equal(rows[3].firstTokenMs, 2000)
  assert.equal(rows[4].playStartMs, 2500)
  assert.deepEqual(rows[5], { traceId: 'L1', event: 'other', timestamp: 3000 })
  const explicit = parse('time,event,value\n2026-01-01T00:00:00Z,asr.final,转写', {
    events: { 'asr.final': 'stopMs' },
    mapping: { transcript: '' },
  })
  assert.equal(explicit.rows[0].stopMs, Date.UTC(2026, 0, 1))
  assert.equal(explicit.rows[0].asrFinalMs, undefined)
  assert.equal(explicit.rows[0].transcript, undefined)
})

test('字段歧义与不认识的输入只做预览，原始列名与类型可用，绝不删行', () => {
  const result = parse(
    '{"rows":[{"a":{"sessionId":"A"},"b":{"session_id":"B"},"noise":null},{"noise":null}]}',
  )
  assert.deepEqual(result.ignored, ['a.sessionId', 'b.session_id', 'noise'])
  assert.deepEqual(result.rows, [{}, {}])
  assert.deepEqual(result.columnTypes, { 'a.sessionId': 'string', 'b.session_id': 'string', noise: 'null' })
  assert.deepEqual(
    parse(JSON.stringify(Object.fromEntries(Object.keys(fields).map((k) => [k, null])))).ignored,
    [],
  )
  assert.throws(() => parse('a,b\n1,2', { mapping: { turnId: 'missing' } }), /未找到映射列/)
  assert.throws(() => parse('{"rows":[],"logs":[]}'), /多个数组/)
  assert.throws(() => parse('{"rows":[]}', { path: 'data.row' }), /行路径/)
  assert.throws(() => parse('[{"x.y":1,"x":{"y":2}}]'), /路径重复/)
})

test('拒绝格式错误、越界、原型键和非法类型；逐行错误标识实际行', () => {
  assert.throws(() => parse('x,x\n1,2'), /重复/)
  assert.throws(() => parse('x,y\n1,2\n3'), /第 3 行/)
  assert.throws(() => parse('x,y\n1,"2'), /引号未闭合/)
  assert.throws(() => parse('{"sampleId":"fine"}\ncorrupt'), /第 2 行/)
  assert.throws(() => parse('{"sampleId":"fine"}\n{"success":"maybe"}'), /第 2 行.*布尔/)
  assert.throws(() => parse('traceId,asrFinalMs\n1,-2'), /第 2 行.*时间/)
  assert.throws(() => parse('[{"sampleId":false}]'), /第 1 行.*文本/)
  assert.throws(() => parse('{"traceId":"x\\u0000y"}'), /控制字符/)
  assert.throws(() => parse('sample_id\n' + 'a'.repeat(129)), /128/)
  assert.throws(() => parse('reply\n' + 'x'.repeat(4001)), /4000/)
  for (const key of ['constructor', '__proto__', 'a.prototype.b'])
    assert.throws(() => parse(JSON.stringify({ [key]: 'x' })), /保留名称/)
  assert.throws(() => parse('{"samples":[]}', { path: 'constructor.prototype' }), /保留名称/)
  assert.throws(() => parse('sampleId\n' + 'a\n'.repeat(1001)), /1000/)
  assert.throws(() => parse('中'.repeat(1_400_000)), /4 MiB/)
})
