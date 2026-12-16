import assert from 'node:assert/strict'
import { test } from 'node:test'
import { invalidIndex, packQueue, unpackQueue, type CompactQueue } from '../evidenceCompact.ts'
import type { ConfirmedTags } from '../evidenceOntology.ts'

const a = '1234abcd-0000-4000-8000-aaaaaaaaaaaa'
const b = '1234abcd-0000-4000-8000-bbbbbbbbbbbb'
const c = 'abc00000-0000-4000-8000-cccccccccccc'
const d = 'abc00000-0000-4000-8000-dddddddddddd'
const e = 'fff88888-0000-4000-8000-eeeeeeeeeeee'
const f = '10000000-0000-4000-8000-ffffffffffff'
const sample = (id: string, ontologyTags?: string) => ({
  id,
  data: { sampleId: 'same-external', ontologyTags },
})
const report = {
  run: { revision: 'ra' },
  other: { revision: 'rb' },
  a: [sample(a, 'X|ｘ|甲|乙|丙'), sample(c), sample(e, 'X'), sample(f, 'a|b')],
  b: [sample(b, 'X|甲'), sample(d, '任意')],
}
const original: ConfirmedTags = {
  runRevision: 'ra',
  otherRevision: 'rb',
  queue: {
    [a]: { unreviewed: 1, stale: 1, confirmed: 2, ignored: 0 },
    [b]: { unreviewed: 1, stale: 0, confirmed: 0, ignored: 1 },
    [d]: { unreviewed: 0, stale: 0, confirmed: 1, ignored: 0 },
    [e]: { unreviewed: 0, stale: 0, confirmed: 1, ignored: 0 },
    [f]: { unreviewed: 2, stale: 0, confirmed: 0, ignored: 0 },
  },
  nodes: [{ id: 'a'.repeat(32), name: '实体', type: 'concept', source: 'manual', sampleIds: [a, d, e] }],
}
const wire = (data: ConfirmedTags = original): CompactQueue =>
  JSON.parse(JSON.stringify(packQueue(data, report.a, report.b)))

test('两侧共用 UUID 前八位时所有冲突项回退，未标注样本也参与消歧，别名计数独立于实体数', () => {
  const packed = wire()
  assert.equal(packed.size, 4)
  assert.deepEqual(packed.counts, {
    [a]: [1, 2, 0],
    [b]: [0, 0, 1],
    [d]: [0, 1, 0],
    fff88888: [0, 1, 0],
  })
  assert.deepEqual(packed.nodes[0].refs, [a, d, 'fff88888'])
  assert.deepEqual(unpackQueue(packed, report), original)
  const reordered = { ...report, a: [...report.a].reverse(), b: [...report.b].reverse() }
  assert.deepEqual(unpackQueue(packed, reordered), original)
  assert.deepEqual(
    unpackQueue(wire({ ...original, otherRevision: 'ra', runRevision: 'rb' }), {
      run: report.other,
      other: report.run,
      a: report.b,
      b: report.a,
    }),
    { ...original, otherRevision: 'ra', runRevision: 'rb' },
  )
})

test('只传未处置样本时无需逐条传输 UUID 或标签，单批次按归一化结果还原', () => {
  const batch = { run: report.run, a: report.a.slice(0, 2), b: [] }
  const data = { runRevision: 'ra', nodes: [], queue: {} }
  const packet = packQueue(data, batch.a)
  assert.deepEqual(JSON.parse(JSON.stringify(packet)), {
    runRevision: 'ra',
    layout: 'compact',
    size: 0,
    counts: {},
    nodes: [],
  })
  assert.deepEqual(unpackQueue(packet, batch), {
    ...data,
    queue: {
      [a]: { unreviewed: 4, stale: 0, confirmed: 0, ignored: 0 },
    },
  })
  assert.throws(() => packQueue({ runRevision: 'ra', nodes: [] }, batch.a), { message: invalidIndex })
})

test('不完整计数、错误批次、越界或重复引用均拒绝还原，不能默认为全部待办', () => {
  function reject(edit: (data: CompactQueue) => void) {
    const data = wire()
    edit(data)
    assert.throws(() => unpackQueue(data, report), { message: invalidIndex })
  }
  reject((q) => delete q.otherRevision)
  reject((q) => (q.runRevision = 'new'))
  reject((q) => q.size++)
  reject((q) => (q.counts[b] = [0, 0, 0]))
  reject((q) => (q.counts[b] = [0, 0, 3]))
  reject((q) => (q.counts[b] = [0, -1, 1]))
  reject((q) => (q.counts[b] = [0, 0, 0.5]))
  reject((q) => q.counts[b].pop())
  reject((q) => {
    delete q.counts[b]
    q.counts['1234abcd'] = [0, 0, 1]
  })
  reject((q) => {
    delete q.counts[b]
    q.counts[e] = [0, 0, 1]
  })
  reject((q) => {
    delete q.counts[b]
    q.counts[c] = [0, 0, 1]
  })
  reject((q) => q.nodes[0].refs.push(d))
  reject((q) => (q.nodes[0].refs[1] = 'unknown'))
  reject((q) => (q.nodes[0].refs[1] = b))
  reject((q) => (q.nodes[0].refs[0] = '1234abcd'))
  reject((q) => (q.nodes[0].refs = []))
  reject((q) => (q.nodes[0].name = ''))
  reject((q) => (q.nodes[0].id = 'broken'))
  reject((q) => q.nodes.push(q.nodes[0]))
  reject((q) => q.nodes.push({ ...q.nodes[0], id: 'b'.repeat(32) }))
  reject((q) => q.nodes.pop())
  reject((q) => q.nodes[0].refs.pop())
  assert.throws(() => unpackQueue(wire(), { ...report, b: [...report.b, report.a[0]] }), {
    message: invalidIndex,
  })
})

test('同报告刷新只复用成员和标签数，决策变化与不同修订的标签总数独立还原', () => {
  const batch = { run: report.run, a: [sample(e, '甲|乙')], b: [] }
  const review = {
    runRevision: 'ra',
    nodes: [],
    queue: { [e]: { unreviewed: 1, stale: 0, confirmed: 0, ignored: 1 } },
  }
  const first = packQueue(review, batch.a)
  const empty = packQueue({ ...review, queue: {} }, batch.a)
  assert.deepEqual(unpackQueue(first, batch), review)
  assert.equal(unpackQueue(empty, batch).queue?.[e].unreviewed, 2)
  assert.deepEqual(unpackQueue(first, batch), review)
  const next = { run: { revision: 'new' }, a: [sample(e, '甲|乙|丙')], b: [] }
  assert.throws(() => unpackQueue(first, next), { message: invalidIndex })
  const added = unpackQueue({ ...first, runRevision: 'new' }, next)
  assert.equal(added.queue?.[e].unreviewed, 2)
  assert.equal(added.queue?.[e].ignored, 1)
  assert.deepEqual(unpackQueue(first, batch), review)
})
