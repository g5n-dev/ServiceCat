import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fieldGroups, fields, type EvidenceReport, type EvidenceRow, type EvidenceRun } from '../evidence.ts'
import { mergeEvidenceTags, normalizeEvidenceTags, splitEvidenceTags } from '../evidenceTags.ts'
import { parseEvidence } from '../server/evidenceInput.ts'
import { assemble, compare } from '../server/evidenceLink.ts'
import { createEvidenceClient } from '../sdk/evidence.mjs'
import { environment } from './httpFixture.ts'

const parse = (text: string) => parseEvidence(text, { format: 'auto' })
const append = (rows: EvidenceRow[], prior?: EvidenceRun, source = 'sdk') =>
  assemble(
    prior,
    'A',
    rows.map((data) => ({ data })),
    source,
  )
const dozen = Array.from({ length: 12 }, (_, i) => 'T' + i)

test('标签统一全角、空格与大小写，按首次出现保留拼写和次序，反复拆合稳定', () => {
  assert.deepEqual(splitEvidenceTags(), [])
  assert.equal(normalizeEvidenceTags(' ; ， |、； '), '')
  const canonical = normalizeEvidenceTags([
    ' ＳＬＡ | 发票，退货; ',
    'sla,  客户　　等级；   ＶＩＰ ',
    'vip',
    'A   B',
    'a b',
  ])
  assert.equal(canonical, 'SLA|发票|退货|客户 等级|VIP|A B')
  assert.deepEqual(splitEvidenceTags(canonical), ['SLA', '发票', '退货', '客户 等级', 'VIP', 'A B'])
  assert.equal(normalizeEvidenceTags(splitEvidenceTags(canonical)), canonical)
  assert.equal(mergeEvidenceTags(canonical, 'a B|VIP|sla|退货'), canonical)
  assert.equal(mergeEvidenceTags(canonical, '账单; SLA'), canonical + '|账单')
  assert.equal(normalizeEvidenceTags(['e\u0301', 'É', 'Ａ｜ＶＩＰ']), 'é|A|VIP')
})

test('CSV、TSV、JSON 与 JSONL 支持明确的标签列、数组和嵌套字段', () => {
  assert.equal(fields.ontologyTags, '本体标签')
  assert.equal(
    Object.values(fieldGroups)
      .flat()
      .filter((k) => k === 'ontologyTags').length,
    1,
  )
  for (const [content, format, key] of [
    ['sampleId,ontology_tags\na,"Ａ, 退款;SLA"', 'csv', 'ontology_tags'],
    ['样本 ID\t本体标签\na\tＡ|退款；SLA', 'tsv', '本体标签'],
    ['[{"sampleId":"a","x":{"entityTags":["Ａ","退款，sla","SLA"]}}]', 'json', 'x.entityTags'],
    ['INFO {"sampleId":"a","实体标签":["Ａ","退款","SLA"]}', 'jsonl', '实体标签'],
    ['{"sampleId":"a","ontologyTags":"A|退款|SLA"}', 'json', 'ontologyTags'],
  ]) {
    const data = parse(content)
    assert.equal(data.format, format)
    assert.equal(data.mapping.ontologyTags, key)
    assert.deepEqual(data.rows, [
      { sampleId: 'a', ontologyTags: key === 'x.entityTags' ? 'A|退款|sla' : 'A|退款|SLA' },
    ])
  }
  const log = parse('{"sampleId":"x","ontologyTags":"售后"}\n{"sampleId":"x","ontologyTags":["账单"]}')
  assert.equal(log.columnTypes.ontologyTags, 'mixed')
  assert.equal(append(log.rows).next.samples[0].data.ontologyTags, '售后|账单')
})

test('泛化标签与多列歧义不做自动映射，显式映射和禁用有效', () => {
  const content = JSON.stringify({
    sampleId: 'A',
    tags: ['private'],
    labels: ['ignore'],
    extra: { tags: ['ignore'] },
    标签: '不可写入',
  })
  for (const key of ['entity', 'ontology']) {
    const result = parse(JSON.stringify({ sampleId: 'A', [key]: { tags: ['ambiguous'] } }))
    assert.deepEqual(result.rows, [{ sampleId: 'A' }])
    assert.deepEqual(result.ignored, [key + '.tags'])
  }
  const generic = parse(content)
  assert.deepEqual(generic.rows, [{ sampleId: 'A' }])
  assert.deepEqual(generic.ignored, ['tags', 'labels', 'extra.tags', '标签'])
  assert.equal(
    parseEvidence(content, { format: 'json', mapping: { ontologyTags: 'tags' } }).rows[0].ontologyTags,
    'private',
  )
  const ambiguous = 'sampleId,entityTags,ontologyTags\nA,first,second'
  assert.deepEqual(parse(ambiguous).ignored, ['entityTags', 'ontologyTags'])
  assert.equal(
    parseEvidence(ambiguous, { format: 'auto', mapping: { ontologyTags: 'entityTags' } }).rows[0]
      .ontologyTags,
    'first',
  )
  assert.deepEqual(
    parseEvidence('sampleId,本体标签\nA,test', { format: 'auto', mapping: { ontologyTags: '' } }).rows,
    [{ sampleId: 'A' }],
  )
})

test('按照规范化后唯一标签和 Unicode 码点限长，超限、伪装空白、控制字符与非法结构明确报错', () => {
  assert.equal(normalizeEvidenceTags([...dozen, 'Ｔ１', 't11']), dozen.join('|'))
  assert.equal(normalizeEvidenceTags('📦'.repeat(80)), '📦'.repeat(80))
  assert.equal(normalizeEvidenceTags(' '.repeat(4095) + 'x'), 'x')
  assert.equal(mergeEvidenceTags('X', ' '.repeat(4095) + 'x'), 'X')
  assert.throws(() => normalizeEvidenceTags(' '.repeat(4096) + 'x'), /4096/)
  assert.throws(() => normalizeEvidenceTags(' '.repeat(1_000_000)), /4096/)
  assert.throws(() => normalizeEvidenceTags(Array(4098).fill('')), /4096/)
  assert.throws(() => normalizeEvidenceTags('📦'.repeat(81)), /80/)
  assert.throws(() => normalizeEvidenceTags('ﬃ'.repeat(27)), /80/)
  assert.throws(() => normalizeEvidenceTags([...dozen, 'T12']), /12/)
  for (const invalid of [
    '\n',
    '\r',
    '\t',
    '\u0000',
    '\u0007',
    '\u007f',
    '\u0085',
    '\u200b',
    '\u2028',
    '\u2029',
    '\u202e',
    '\ufeff',
    '\ud800',
  ]) {
    assert.throws(
      () => parse(JSON.stringify({ sampleId: 'a', ontologyTags: ['订单', invalid] })),
      /第 1 行.*控制字符/,
    )
  }
  assert.throws(() => parse('sampleId,本体标签\na,"售后\n退款"'), /第 2 行.*控制字符/)
  assert.throws(() => parse('sampleId,本体标签\na,"\n"'), /第 2 行.*控制字符/)
  for (const value of [
    1,
    true,
    {},
    { reply: '意外映射' },
    ['A', null],
    ['A', 2],
    ['A', false],
    [['A']],
    [{ name: 'X' }],
  ]) {
    assert.throws(
      () =>
        parse(
          JSON.stringify([
            { sampleId: 'a', ontologyTags: 'ok' },
            { sampleId: 'b', ontologyTags: value },
          ]),
        ),
      /第 2 行.*一维文本数组/,
    )
  }
  assert.throws(
    () => parseEvidence('{"extra":{"reply":"错位"}}', { format: 'json', mapping: { ontologyTags: 'extra' } }),
    /一维文本数组/,
  )
})

test('只有标识和有效标签即可收录，缺标签不制造样本，标签不会自动配对或贡献指标', () => {
  const a = append([{ sampleId: 'a', ontologyTags: 'Ａ， 售后|a' }])
  assert.deepEqual(a.errors, [])
  assert.deepEqual(a.next.samples[0].data, { sampleId: 'a', ontologyTags: 'A|售后' })
  const b = append([{ sampleId: 'b', ontologyTags: 'A|售后' }])
  const report = compare(a.next, b.next)
  assert.deepEqual(report.matches, [])
  assert.deepEqual(report.advice, [])
  assert.ok(report.metrics.every((m) => m.a.n === 0 && m.b.n === 0))
  for (const value of [[], '', null, ' | ， ']) {
    const fragment = parse(JSON.stringify({ sampleId: 'a', ontologyTags: value })).rows
    assert.deepEqual(fragment, [{ sampleId: 'a' }])
    assert.match(append(fragment).errors[0], /未识别有效观测值/)
  }
  assert.match(append([{ ontologyTags: '订单' }]).errors[0], /缺少样本 ID/)
})

test('同样本按稳定标识合并标签，冲突及超过合并上限都不写入额外数据和索引', () => {
  const a = append([
    { sampleId: 'a', traceId: 'tr', reply: 'A', ontologyTags: '账单' },
    { sampleId: 'b', reply: 'B' },
  ])
  const b = append(
    [
      { traceId: 'tr', ontologyTags: 'SLA|退货' },
      { sampleId: 'a', ontologyTags: 'sla，发票' },
    ],
    a.next,
    'probe',
  )
  assert.equal(b.updated, 2)
  assert.equal(b.next.samples[0].data.ontologyTags, '账单|SLA|退货|发票')
  assert.deepEqual(b.next.samples[0].sources, ['sdk', 'probe'])
  const retry = append([{ traceId: 'tr', ontologyTags: '发票,账单,sla;退货' }], b.next, 'sidecar')
  assert.equal(retry.unchanged, 1)
  assert.deepEqual(retry.next, b.next)
  for (const row of [
    { sampleId: 'a', ontologyTags: 'X', reply: 'C' },
    { sampleId: 'b', traceId: 'tr', ontologyTags: 'Y' },
    { sampleId: 'a', audioId: 'new', success: false, ontologyTags: dozen.join('|') },
    { sampleId: 'a', ontologyTags: '\u0000', responseMs: 500 },
  ]) {
    const attempt = append([row], b.next, 'sidecar')
    assert.equal(attempt.updated, 0)
    assert.equal(attempt.errors.length, 1)
    assert.deepEqual(attempt.next, b.next)
  }
  assert.equal(a.next.samples[0].data.ontologyTags, '账单')
})

test('临时 API 和 SDK 真实写入、重试与重启，后续行报错时整批回滚', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const { url: baseUrl } = await admin.call('/evidence')
  const { key: token } = await admin.call('/evidence/key', { action: 'rotate' })
  const client = createEvidenceClient({ baseUrl, run: 'A', token })
  const first = await client.probe({ sampleId: 'main', traceId: 'T', ontologyTags: ['账单', 'ＳＬＡ'] })
  assert.deepEqual(first, { added: 1, updated: 0, unchanged: 0, report: { run: 'A' } })
  const report = (): Promise<EvidenceReport> => admin.call('/evidence/report?run=A')
  const prior = await report()
  const packet = { run: 'A', content: 'traceId,实体标签\nT,发票|sla\nT,退货' }
  const preview = await admin.call('/evidence/preview', packet)
  assert.deepEqual(preview.errors, [])
  assert.equal(preview.mapping.ontologyTags, '实体标签')
  assert.equal(preview.updated, 2)
  assert.deepEqual(await report(), prior)
  await admin.call('/evidence/import', packet)
  const updated = await report()
  assert.notEqual(updated.run.revision, prior.run.revision)
  assert.equal(updated.a[0].data.ontologyTags, '账单|SLA|发票|退货')
  assert.equal((await client.probe({ sampleId: 'main', entityTags: 'sla；账单，退货；发票' })).unchanged, 1)
  assert.deepEqual(await report(), updated)
  const body = {
    run: 'A',
    rows: [
      { sampleId: 'new', reply: '不可部分保存' },
      { sampleId: 'main', ontologyTags: dozen },
    ],
  }
  assert.match((await admin.call('/evidence/import', body, 409)).error, /第 2 条.*12 个本体标签/)
  await admin.call(
    '/evidence/import',
    { run: 'A', rows: [{ sampleId: 'main', ontologyTags: dozen.concat('overflow') }] },
    400,
  )
  await admin.call(
    '/evidence/import',
    {
      run: 'A',
      rows: [
        { sampleId: 'main', ontologyTags: '新标签' },
        { sampleId: 'main', traceId: '冲突', reply: 'A' },
      ],
    },
    409,
  )
  await reopenWorkspace()
  assert.deepEqual(await report(), updated)
})
