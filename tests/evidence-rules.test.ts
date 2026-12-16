import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { EvidenceReport, EvidenceRow } from '../evidence.ts'
import { judge, matchDigest, ruleLimits, type Gate, type RuleHistory } from '../evidenceRules.ts'
import { assemble, compare } from '../server/evidenceLink.ts'
import { credential, environment } from './httpFixture.ts'

const index = '/evidence/rules'
const publish = index + '/publish'
const record = index + '/record'
const empty = { versions: [], records: [] }
const speed: Gate = {
  key: 'responseMs',
  name: '回复生成耗时',
  layer: '生成',
  unit: 'ms',
  scope: 'a',
  stat: 'p95',
  op: 'lte',
  target: 500,
  minN: 1,
}
const success: Gate = {
  key: 'success',
  name: '业务成功率',
  layer: '端到端',
  unit: '%',
  scope: 'delta',
  stat: 'value',
  op: 'gte',
  target: 50,
  minN: 2,
}
const initial = { base: null, note: '初版响应时限', gates: [speed] }
const sample = { run: 'A', rows: [{ sampleId: 'private-id', userText: '不保存客户原话', responseMs: 500 }] }
function selection(report: EvidenceReport, version: string) {
  const target = { run: report.run.run, revA: report.run.revision, version, note: '' }
  if (!report.other) return target
  return {
    ...target,
    other: report.other.run,
    revB: report.other.revision,
    matchDigest: matchDigest(report.matches),
  }
}

test('仅按双侧有效配对判定 B−A 的百分点和 P95；样本不足显示观测值，缺证据不给通过', () => {
  const make = (run: string, rows: EvidenceRow[]) =>
    assemble(
      undefined,
      run,
      rows.map((data) => ({ data })),
      'fixture',
    ).next
  const a = make('A', [
    { sampleId: '1', responseMs: 500, success: false },
    { sampleId: '2', responseMs: 300, success: true },
    { sampleId: 'extra-a', responseMs: 9000, success: true },
  ])
  const b = make('B', [
    { sampleId: '2', responseMs: 450, success: true },
    { sampleId: 'extra-b', responseMs: 10, success: false },
    { sampleId: '1', responseMs: 200, success: true },
  ])
  const { metrics, matches } = compare(a, b)
  const checks: Gate[] = [
    success,
    { ...speed, scope: 'delta', target: -50 },
    { ...speed, scope: 'b', target: 450 },
  ]
  assert.deepEqual(judge(checks, metrics), {
    status: 'pass',
    results: [
      { status: 'pass', n: 2, value: 50 },
      { status: 'pass', n: 2, value: -50 },
      { status: 'pass', n: 3, value: 450 },
    ],
  })
  assert.equal(matchDigest(matches), matchDigest([...matches].reverse()))
  assert.notEqual(matchDigest(matches), matchDigest(matches.slice(1)))
  const few = { ...success, minN: 3 }
  assert.deepEqual(judge([few], metrics), {
    status: 'unknown',
    results: [{ status: 'unknown', n: 2, value: 50 }],
  })
  assert.equal(judge([few, speed], metrics).status, 'fail')
  assert.equal(judge([], metrics).status, 'unknown')
  assert.equal(judge(checks, compare(a).metrics).status, 'unknown')
  for (const g of [
    { ...speed, unit: 's' },
    { ...speed, layer: '其他' },
    { ...speed, key: 'custom.gone' },
  ]) {
    assert.deepEqual(judge([g], metrics).results, [{ status: 'unknown', n: 0 }])
  }
})

test('运营迭代、管理员从旧版恢复，原批次同版重测与新旧判定留存，重启和删除原始批次不篡改快照', async (t) => {
  const { admin, account, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const { report } = await operator.call('/evidence/import', sample)
  assert.deepEqual(await operator.call(index), empty)
  const v1: RuleHistory = await operator.call(publish, initial)
  const one = v1.versions[0]
  assert.equal(one.seq, 1)
  assert.equal(one.author, 'operator')
  await admin.call(publish, initial, 409)
  const input = selection(report, one.id)
  await operator.call(record, { ...input, verdict: { status: 'pass' } }, 400)
  const first: RuleHistory = await operator.call(record, { ...input, note: '边界正好达标' })
  assert.equal(first.records[0].verdict.status, 'pass')
  assert.equal(first.records[0].note, '边界正好达标')
  const change = { base: one.id, parent: one.id, note: '缩短响应时限', gates: [{ ...speed, target: 499.99 }] }
  const second: RuleHistory = await admin.call(publish, change)
  const two = second.versions[0]
  assert.equal(two.parent, one.id)
  assert.equal(two.seq, 2)
  assert.equal(two.author, 'admin')
  await operator.call(publish, change, 409)
  const history: RuleHistory = await operator.call(record, selection(report, two.id))
  assert.equal(history.records[0].author, 'operator')
  assert.equal(history.records[0].verdict.status, 'fail')
  assert.deepEqual(history.records[1], first.records[0])
  assert.equal(history.records[0].revA, history.records[1].revA)
  const again: RuleHistory = await admin.call(record, input)
  assert.equal(again.records[0].verdict.status, 'pass')
  assert.equal(again.versions[0].id, two.id)
  const restored: RuleHistory = await admin.call(publish, {
    base: two.id,
    parent: one.id,
    note: '恢复初版时限',
    gates: one.gates,
  })
  assert.deepEqual(
    restored.versions.map((v) => v.seq),
    [3, 2, 1],
  )
  assert.equal(restored.versions[0].parent, one.id)
  assert.deepEqual(restored.versions[0].gates, one.gates)
  assert.deepEqual(restored.versions.slice(1), second.versions)
  assert.doesNotMatch(JSON.stringify(restored), /private-id|不保存客户原话/)
  await admin.call('/evidence/remove', { run: 'A', revision: input.revA })
  await reopenWorkspace()
  assert.deepEqual(await operator.call(index), restored)
  await admin.call(record, input, 400)
  await admin.call('/evidence/import', sample)
  await admin.call(record, input, 409)
  assert.deepEqual(await admin.call(index), restored)
})

test('批次版本和人工配对均需与预览一致，拒绝旧快照，缺配对记录为待补数', async (t) => {
  const { admin } = await environment(t)
  await admin.call('/evidence/import', sample)
  await admin.call('/evidence/import', { run: 'B', rows: [{ sampleId: 'other', responseMs: 300 }] })
  const history: RuleHistory = await admin.call(publish, {
    ...initial,
    gates: [{ ...speed, scope: 'delta', target: -200 }],
  })
  const version = history.versions[0].id
  const report: EvidenceReport = await admin.call('/evidence/report?run=A&other=B')
  const stale = selection(report, version)
  const noPair: RuleHistory = await admin.call(record, stale)
  assert.equal(noPair.records[0].verdict.status, 'unknown')
  assert.equal(noPair.records[0].verdict.results[0].n, 0)
  await admin.call(record, { ...stale, matchDigest: undefined }, 400)
  const linked: EvidenceReport = await admin.call('/evidence/link', {
    run: 'A',
    other: 'B',
    revA: report.run.revision,
    revB: report.other!.revision,
    a: report.a[0].id,
    b: report.b[0].id,
  })
  await admin.call(record, stale, 409)
  const current = selection(linked, version)
  const actual: RuleHistory = await admin.call(record, current)
  assert.deepEqual(actual.records[0].verdict.results, [{ status: 'pass', n: 1, value: -200 }])
  assert.equal(actual.records[0].matchDigest, matchDigest(linked.matches))
  await admin.call('/evidence/import', { run: 'B', rows: [{ sampleId: 'other', success: true }] })
  await admin.call(record, current, 409)
  assert.deepEqual(await admin.call(index), actual)
})

test('规则只允许本租户管理员及运营访问，校验门槛、范围、重复项、统计口径和父版本', async (t) => {
  const { admin, account, browser, guest } = await environment(t)
  for (const client of [guest, await account('agent')]) {
    await client.call(index, undefined, 403)
    await client.call(publish, initial, 403)
    await client.call(record, {}, 403)
  }
  for (const patch of [
    { note: ' ' },
    { note: '太'.repeat(241) },
    { gates: [] },
    { gates: Array(21).fill(speed) },
    { gates: [{ ...speed, minN: 0 }] },
    { gates: [{ ...speed, minN: 1.2 }] },
    { gates: [{ ...speed, minN: 2001 }] },
    { gates: [{ ...speed, key: 'fake' }] },
    { gates: [{ ...speed, name: '伪造' }] },
    { gates: [{ ...success, stat: 'p95' }] },
    { gates: [speed, speed] },
    { gates: [speed, { ...speed, op: 'gte', target: 501 }] },
    { author: '伪造' },
  ])
    await admin.call(publish, { ...initial, ...patch }, 400)
  await admin.call(publish, { ...initial, parent: randomUUID() }, 409)
  assert.deepEqual(await admin.call(index), empty)
  const { versions }: RuleHistory = await admin.call(publish, {
    ...initial,
    gates: [speed, { ...speed, op: 'gte', target: 0 }],
  })
  const login = { name: 'admin', password: credential() }
  await admin.call('/tenants', { slug: 'review', name: '另一个工作区', password: login.password }, 201)
  const peer = browser(false, 'review')
  await peer.call('/auth/login', login)
  assert.deepEqual(await peer.call(index), empty)
  await peer.call(publish, { ...initial, parent: versions[0].id }, 409)
  const { report } = await peer.call('/evidence/import', sample)
  await peer.call(record, selection(report, versions[0].id), 409)
  assert.deepEqual(await peer.call(index), empty)
})

test('回复检查可单独发布并迭代为组合版本；独立质检不会生成空的批次评测记录', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const { report } = await admin.call('/evidence/import', sample)
  const check = { id: randomUUID(), name: '答复包含退款说明', type: 'includes', value: '退款' }
  const draft = { base: null, note: '只检查回复', gates: [], checks: [check] }
  for (const checks of [
    [],
    [check, check],
    [{ ...check, value: '' }],
    [{ ...check, type: 'ai' }],
    Array.from({ length: 11 }, () => ({ ...check, id: randomUUID() })),
  ])
    await admin.call(publish, { ...draft, checks }, 400)
  const first: RuleHistory = await admin.call(publish, draft)
  assert.deepEqual(first.versions[0].checks, [check])
  assert.deepEqual(first.versions[0].gates, [])
  const id = first.versions[0].id
  const error = await admin.call(record, selection(report, id), 400)
  assert.match(error.error, /回复质检/)
  const combined: RuleHistory = await admin.call(publish, {
    base: id,
    parent: id,
    note: '加入批次时限',
    gates: [speed],
    checks: [{ ...check, value: '退回' }],
  })
  const result: RuleHistory = await admin.call(record, selection(report, combined.versions[0].id))
  assert.equal(result.records.length, 1)
  assert.deepEqual(result.records[0].verdict, {
    status: 'pass',
    results: [{ status: 'pass', n: 1, value: 500 }],
  })
  assert.deepEqual(result.versions[1], first.versions[0])
  await reopenWorkspace()
  assert.deepEqual(await admin.call(index), result)
})

test('历史上限独立生效，最近序号持续递增，版本出界时不能继续记录或留下无规则的孤立记录', async (t) => {
  const { admin } = await environment(t)
  const { report } = await admin.call('/evidence/import', sample)
  let state: RuleHistory = await admin.call(publish, initial)
  const first = state.versions[0].id
  const payload = selection(report, first)
  for (let i = 0; i <= ruleLimits.records; i++) {
    state = await admin.call(record, { ...payload, note: String(i) })
  }
  assert.equal(state.records.length, ruleLimits.records)
  assert.equal(state.records.at(-1)?.note, '1')
  for (let i = 0; i < ruleLimits.versions; i++) {
    state = await admin.call(publish, { ...initial, base: state.versions[0].id, note: '变更 ' + i })
  }
  assert.equal(state.versions.length, ruleLimits.versions)
  assert.equal(state.versions[0].seq, ruleLimits.versions + 1)
  assert.equal(state.versions.at(-1)?.seq, 2)
  assert.deepEqual(state.records, [])
  await admin.call(record, payload, 409)
  assert.deepEqual(await admin.call(index), state)
})
