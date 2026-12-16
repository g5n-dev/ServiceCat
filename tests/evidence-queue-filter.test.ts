import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RunInfo, Sample } from '../evidence.ts'
import type { TagCounts, TagGroup } from '../evidenceOntology.ts'
import { outstanding, pendingGroups, reviewFilter, type TagFilter } from '../web/evidenceQueue.ts'

const run = (run: string, count: number): RunInfo => ({
  run,
  id: 'run-' + run,
  revision: 'revision-' + run,
  count,
  at: 1,
  sources: ['sdk'],
})
const sample = (id: string, ontologyTags?: string, sampleId = id): Sample => ({
  id,
  data: { sampleId, ontologyTags },
  sources: ['sdk'],
})
const counts = (partial: Partial<TagCounts>): TagCounts => ({
  unreviewed: 0,
  stale: 0,
  confirmed: 0,
  ignored: 0,
  ...partial,
})
const select = (filter: TagFilter, entity = '') => ({ filter, entity })
const empty = { entries: [], total: 0 }

test('计划覆盖首屏 20 条以后的样本，保留传入顺序，只遍历筛选后的行且仅处理有待办的样本', () => {
  const report = { run: run('A', 27) }
  const rows = Array.from({ length: 27 }, (_, i) => ({ a: { sample: sample('a' + i, '甲|乙') } }))
  const queue = Object.fromEntries(rows.map(({ a }) => [a.sample.id, counts({ ignored: 2 })]))
  queue.a5 = counts({ unreviewed: 2 })
  queue.a21 = counts({ unreviewed: 1, stale: 1 })
  queue.a26 = counts({ confirmed: 1, stale: 1 })
  const f = reviewFilter({ queue }, 'both', select('pending'))
  assert.deepEqual(rows.filter(f.matches), [rows[5], rows[21], rows[26]])
  const plan = f.plan(rows, report)
  assert.equal(plan.total, 5)
  assert.deepEqual(
    plan.entries,
    [5, 21, 26].map((i) => ({
      sample: rows[i].a.sample,
      run: report.run,
      side: 'A',
    })),
  )
  assert.deepEqual(f.plan([rows[26], rows[5]], report), {
    total: 3,
    entries: [plan.entries[2], plan.entries[0]],
  })
})

test('无标签行仍可查看，缺失队列不伪造待办，单侧缺行和缺批次时不借用另一侧的身份', () => {
  const runA = run('A', 1)
  const runB = run('B', 1)
  const blank = { a: { sample: sample('plain') } }
  const onlyB = { b: { sample: sample('tagged', '保修') } }
  const queue = { tagged: counts({ stale: 1 }) }
  const all = reviewFilter({ queue }, 'both', select('all'))
  assert.equal(all.matches(blank), true)
  assert.equal(all.summary(blank), undefined)
  assert.deepEqual(all.summary(onlyB), { label: '待处理', sides: 'B 1' })
  assert.deepEqual(all.plan([blank], { run: runA }), empty)
  for (const filter of ['pending', 'unreviewed', 'stale', 'confirmed', 'ignored'] as const)
    assert.equal(reviewFilter({ queue }, 'both', select(filter)).matches(blank), false)
  const a = reviewFilter({ queue }, 'a', select('all'))
  const b = reviewFilter({ queue }, 'b', select('pending'))
  assert.equal(a.matches(onlyB), false)
  assert.equal(b.matches(blank), false)
  assert.equal(b.matches(onlyB), true)
  assert.deepEqual(b.plan([onlyB], { run: runA }), empty)
  assert.deepEqual(b.plan([blank, onlyB], { run: runA, other: runB }), {
    entries: [{ sample: onlyB.b.sample, side: 'B', run: runB }],
    total: 1,
  })
  assert.deepEqual(reviewFilter({}, 'both', select('all')).plan([onlyB], { run: runA, other: runB }), empty)
  assert.equal(reviewFilter({}, 'both', select('pending')).matches(onlyB), false)
})

test('两侧共用外部 ID 时，实体和状态必须命中同一内部样本，双侧均命中按原侧安排', () => {
  const a = sample('internal-a', '已绑定|需复核', 'external')
  const b = sample('internal-b', '另一个实体|新标签|忽略', 'external')
  const pair = { a: { sample: a }, b: { sample: b } }
  const report = { run: run('A', 1), other: run('B', 1) }
  const index = {
    bySample: new Map([
      [a.id, [{ id: 'x' }]],
      [b.id, [{ id: 'y' }]],
    ]),
    queue: {
      [a.id]: counts({ confirmed: 1, stale: 1 }),
      [b.id]: counts({ confirmed: 1, unreviewed: 1, ignored: 1 }),
    },
  }
  for (const mismatch of [select('unreviewed', 'x'), select('stale', 'y'), select('ignored', 'x')]) {
    const f = reviewFilter(index, 'both', mismatch)
    assert.equal(f.matches(pair), false)
    assert.deepEqual(f.plan([pair], report), empty)
  }
  const entries = [
    { sample: a, run: report.run, side: 'A' },
    { sample: b, run: report.other, side: 'B' },
  ]
  const both = reviewFilter(index, 'both', select('pending'))
  assert.deepEqual(both.summary(pair), { label: '待处理', sides: 'A 1 / B 1' })
  assert.deepEqual(reviewFilter(index, 'both', select('ignored')).summary(pair), {
    label: '已忽略',
    sides: 'B 1',
  })
  assert.equal(reviewFilter(index, 'both', select('stale', 'y')).summary(pair), undefined)
  assert.deepEqual(reviewFilter(index, 'a', select('pending')).summary(pair), {
    label: '待处理',
    sides: 'A 1',
  })
  assert.equal(
    reviewFilter(index, 'both', select('all')).summary({ a: { sample: { ...a, id: 'settled' } } }),
    undefined,
  )
  assert.deepEqual(both.plan([pair], report), { total: 2, entries })
  for (const [selection, side] of [
    [select('stale', 'x'), 0],
    [select('unreviewed', 'y'), 1],
  ] as const) {
    const f = reviewFilter(index, 'both', selection)
    assert.equal(f.matches(pair), true)
    assert.deepEqual(f.plan([pair], report), { entries: [entries[side]], total: 1 })
    assert.equal(reviewFilter(index, side ? 'a' : 'b', selection).matches(pair), false)
  }
  for (const selection of [select('confirmed', 'x'), select('ignored', 'y')]) {
    const done = reviewFilter(index, 'both', selection)
    assert.equal(done.matches(pair), true)
    assert.deepEqual(done.plan([pair], report), empty)
  }
})

function group(label: string, status: TagGroup['status'], extra: Partial<TagGroup> = {}): TagGroup {
  return { label, status, sampleIds: ['one'], run: 'A', revision: null, candidates: [], ...extra }
}
const override = { sampleId: 'one', by: 'reviewer', at: 1 }

test('同一实体下两个过期标签各算一项，推荐、歧义和未匹配各计未审，计划每个样本只打开一次', () => {
  const anchor = group('售后', 'confirmed', { nodeId: 'x' })
  const stale = [
    group('保修', 'confirmed', { nodeId: 'x', pendingSampleIds: ['one'] }),
    group('维修', 'ignored', { overrides: [{ ...override, status: 'stale', nodeId: 'x' }] }),
  ]
  const fresh = [group('甲', 'suggested'), group('乙', 'ambiguous'), group('丙', 'unmatched')]
  const groups = [anchor, ...stale, ...fresh, group('旧称', 'ignored')]
  const s = sample('one', groups.map((g) => g.label).join('|'))
  const data = { confirmed: 1, ignored: 1, unreviewed: 3, stale: 2 }
  const index = { bySample: new Map([[s.id, [{ id: 'x' }]]]), queue: { one: data } }
  const report = { run: run('A', 1) }
  assert.equal(
    reviewFilter({ queue: { [s.id]: counts({ ignored: 2 }) } }, 'both', select('all')).summary({
      a: { sample: s },
    }),
    undefined,
  )
  for (const [filter, expected] of [
    ['all', [...stale, ...fresh]],
    ['pending', [...stale, ...fresh]],
    ['stale', stale],
    ['unreviewed', fresh],
    ['ignored', []],
    ['confirmed', []],
  ] as const) {
    const selection = select(filter, 'x')
    assert.equal(outstanding(data, filter), expected.length)
    assert.deepEqual(pendingGroups(groups, s.id, selection), expected)
    const plan = reviewFilter(index, 'both', selection).plan([{ a: { sample: s } }], report)
    assert.equal(plan.total, expected.length)
    assert.deepEqual(plan.entries, expected.length ? [{ sample: s, run: report.run, side: 'A' }] : [])
  }
})

test('重新读取单样本后，其他人撤销、改绑或处理完的标签不能继续操作，例外优先于默认', () => {
  const anchor = group('设备', 'confirmed', { nodeId: 'x' })
  const open = group('保修', 'unmatched')
  const selection = select('pending', 'x')
  const pending = (...groups: TagGroup[]) => pendingGroups(groups, 'one', selection)
  assert.deepEqual(pending(anchor, open), [open])
  assert.deepEqual(pending(open), [])
  assert.deepEqual(pending({ ...anchor, pendingSampleIds: ['one'] }, open), [])
  for (const action of [
    { status: 'ignored' },
    { status: 'stale', nodeId: 'x' },
    { status: 'confirmed', nodeId: 'y' },
  ] as const) {
    assert.deepEqual(pending({ ...anchor, overrides: [{ ...override, ...action }] }, open), [])
  }
  const reassigned = group('设备', 'stale', {
    overrides: [{ ...override, status: 'confirmed', nodeId: 'x' }],
  })
  assert.deepEqual(pending(reassigned, open), [open])
  const settled = group('保修', 'confirmed', {
    nodeId: 'x',
    pendingSampleIds: ['one'],
    overrides: [{ ...override, status: 'ignored' }],
  })
  assert.deepEqual(pending(reassigned, settled), [])
  assert.deepEqual(pending(anchor, group('保修', 'confirmed', { nodeId: 'y' })), [])
})
