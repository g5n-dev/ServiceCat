import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import { invalidIndex, packQueue, prepareQueue, unpackQueue, type CompactQueue } from '../evidenceCompact.ts'
import { hydrateTagReport, tagKey, type ConfirmedTags, type TagReport } from '../evidenceOntology.ts'
import { environment } from './httpFixture.ts'

function largePair(label: (i: number) => string) {
  const samples = Array.from({ length: 1025 }, (_, i) => ({
    // The last row collides with the first prefix, across the two sides.
    id: (i % 1024).toString(16).padStart(8, '0') + '-0000-4000-8000-' + String(i).padStart(12, '0'),
    data: {
      get ontologyTags() {
        return label(i)
      },
    },
  }))
  return {
    run: { revision: 'old' },
    other: { revision: 'new' },
    a: samples.slice(0, 512),
    b: samples.slice(512),
  }
}

test('准备期间关闭对比不缓存半份索引，重新打开后复用完整标签数并独立解析两侧冲突引用', async (t) => {
  let time = 0
  t.mock.method(performance, 'now', () => (time += 3))
  const interrupted = new AbortController()
  let reads = 0
  const pair = largePair((i) => {
    reads++
    if (i === 0) setTimeout(() => interrupted.abort(), 0)
    return i === 1024 ? 'ＣＡＦÉ|Cafe\u0301|배송|物流' : '📦|配送|配送'
  })
  const first = pair.a[0].id,
    last = pair.b.at(-1)!.id
  const compact = packQueue(
    {
      runRevision: 'old',
      otherRevision: 'new',
      nodes: [],
      queue: {
        [first]: { unreviewed: 1, ignored: 1, confirmed: 0, stale: 0 },
        [last]: { unreviewed: 1, ignored: 0, confirmed: 0, stale: 2 },
      },
    },
    pair.a,
    pair.b,
  )
  assert.deepEqual(Object.keys(compact.counts), [first, last])
  const pending = prepareQueue(pair, interrupted.signal)
  assert.equal(reads, 0)
  await pending
  assert.ok(interrupted.signal.aborted && reads > 0 && reads < 1025)
  reads = 0
  const ready = new AbortController()
  await Promise.all([prepareQueue(pair, ready.signal), prepareQueue(pair, ready.signal)])
  assert.ok(reads >= 1025)
  const complete = reads
  await prepareQueue(pair, ready.signal)
  const { queue } = unpackQueue(compact, pair)
  assert.equal(Object.keys(queue!).length, 1025)
  assert.deepEqual(queue![first], { unreviewed: 1, ignored: 1, confirmed: 0, stale: 0 })
  assert.deepEqual(queue![last], { unreviewed: 1, ignored: 0, confirmed: 0, stale: 2 })
  assert.equal(reads, complete)
})

test('准备失败与取消均不残留半成品，小报告保持按需解析', async () => {
  const controller = new AbortController()
  const invalid = largePair((i) => (i === 1024 ? 'error\u200d' : 'safe'))
  await prepareQueue({ ...invalid, a: [], b: invalid.b.slice(-1) }, controller.signal)
  await prepareQueue(invalid, AbortSignal.abort())
  await assert.rejects(prepareQueue(invalid, controller.signal), /隐藏字符/)
  const wire: CompactQueue = {
    runRevision: 'old',
    otherRevision: 'new',
    layout: 'compact',
    nodes: [],
    counts: {},
    size: 0,
  }
  assert.throws(() => unpackQueue(wire, invalid), /隐藏字符/)
  const repeated = { ...invalid, b: [...invalid.b.slice(0, -1), invalid.a[0]] }
  await assert.rejects(prepareQueue(repeated, controller.signal), { message: invalidIndex })
  assert.throws(() => unpackQueue(wire, repeated), { message: invalidIndex })
})

test('跨语言同名实体按 ID 复核，批次内不同拼写沿用首个标签，压缩队列与原样本、整批读数一致', async (t) => {
  const { admin } = await environment(t)
  const path = '/evidence/ontology'
  const pair = '?run=A&other=B'
  const aliases = ['ＡＣＭＥ　　维修', 'acme 维修', 'Å', 'A\u030a', 'İ', 'i\u0307']
  const long = '𠀀'.repeat(80)
  const wide = 'İ'.repeat(80)
  const labels = [...aliases, long, wide, '售后', '配送', '設置', '交換', 'موعد', '교환', 'цена']
  const first = { sampleId: 'same', ontologyTags: labels }
  await admin.call('/knowledge/ontology/nodes', { type: 'product', name: 'Acme 维修' })
  await admin.call('/knowledge/ontology/nodes', { type: 'concept', name: aliases[0] })
  await admin.call('/evidence/import', {
    run: 'A',
    rows: [first, { sampleId: 'other', ontologyTags: ['acme 维修', 'å'] }],
  })
  await admin.call('/evidence/import', {
    run: 'B',
    rows: [{ sampleId: 'same', ontologyTags: ['å', 'acme 维修', 'i\u0307'] }],
  })
  const report: EvidenceReport = await admin.call('/evidence/report' + pair)
  const [a, sibling] = report.a.map((s) => s.id)
  const b = report.b[0].id
  const read = async () => {
    const data: TagReport = await admin.call(path + pair)
    assert.deepEqual(hydrateTagReport(await admin.call(path + pair + '&view=reviewed'), report), data)
    const query = path + pair + '&view=confirmed&queue=1'
    const wire: CompactQueue = await admin.call(query + '&layout=compact')
    const decoded = unpackQueue(wire, report)
    assert.deepEqual(decoded, await admin.call(query))
    return { data, decoded }
  }
  const { data, decoded } = await read()
  assert.equal(decoded.queue?.[a].unreviewed, 12)
  assert.equal(decoded.queue?.[sibling].unreviewed, 2)
  assert.equal(decoded.queue?.[b].unreviewed, 3)
  const group = data.groups.find((g) => g.label === 'ACME 维修')!
  assert.equal(group.status, 'ambiguous')
  assert.deepEqual(group.sampleIds, [a, sibling])
  assert.equal(group.candidates.length, 2)
  const [one, two] = group.candidates.map((id) => data.nodes.find((n) => n.id === id)!)
  assert.notEqual(one.id, two.id)
  assert.equal(tagKey(one.name), tagKey(two.name))
  async function confirm(run: string, label: string, node: typeof one) {
    const g = data.groups.find((g) => g.run === run && tagKey(g.label) === tagKey(label))!
    await admin.call(path, {
      run,
      runRevision: run === 'A' ? data.runRevision : data.otherRevision,
      revision: g.revision,
      action: 'confirm',
      label,
      nodeId: node.id,
      nodeRevision: node.revision,
    })
  }
  await confirm('A', aliases[0], one)
  await confirm('A', 'å', one)
  await confirm('A', long, two)
  await confirm('A', wide, two)
  await confirm('B', 'ACME 维修', two)
  await confirm('B', 'İ', two)
  const reviewed = await read()
  assert.deepEqual(reviewed.decoded.queue, {
    [a]: { confirmed: 4, unreviewed: 8, ignored: 0, stale: 0 },
    [sibling]: { confirmed: 2, unreviewed: 0, ignored: 0, stale: 0 },
    [b]: { confirmed: 2, unreviewed: 1, ignored: 0, stale: 0 },
  })
  assert.deepEqual(
    reviewed.decoded.nodes.map((n) => [n.id, n.sampleIds]),
    [
      [one.id, [a, sibling]],
      [two.id, [a, b]],
    ],
  )
  const params = new URLSearchParams({ run: 'A', sampleId: sibling, runRevision: data.runRevision })
  const single: TagReport = await admin.call(path + '/sample?' + params)
  assert.deepEqual(
    single.groups.map((g) => g.label),
    ['acme 维修', 'å'],
  )
  assert.equal(single.groups[0].revision, reviewed.data.groups[0].revision)
  await admin.call(path + '?view=sample', {
    run: 'A',
    runRevision: data.runRevision,
    sampleId: sibling,
    queueEntityId: one.id,
    label: single.groups[0].label,
    revision: single.groups[0].revision,
    action: 'ignore',
  })
  const updated = await read()
  assert.deepEqual(updated.decoded.nodes, reviewed.decoded.nodes)
  assert.deepEqual(updated.decoded.queue, {
    ...reviewed.decoded.queue,
    [sibling]: { confirmed: 1, unreviewed: 0, ignored: 1, stale: 0 },
  })
})

test('相同修订重读不共享可写计数或引用数组，新报告按自己的标签重新计算', () => {
  const id = '00000000-0000-4000-8000-000000000001'
  const batch = (ontologyTags: string) => ({
    run: { revision: 'same' },
    a: [{ id, data: { ontologyTags } }],
    b: [],
  })
  const first = batch('Ａ｜a｜ｅ́｜É｜📦')
  const original: ConfirmedTags = {
    runRevision: 'same',
    queue: { [id]: { confirmed: 2, unreviewed: 1, ignored: 0, stale: 0 } },
    nodes: [{ id: 'b'.repeat(32), type: 'concept', source: 'manual', name: '配送', sampleIds: [id] }],
  }
  const packet = packQueue(original, first.a)
  const edited = unpackQueue(packet, first)
  edited.nodes[0].sampleIds.pop()
  edited.nodes[0].name = '临时改名'
  edited.queue![id].unreviewed = 99
  assert.deepEqual(unpackQueue(packet, first), original)
  const fresh = batch('A|B|C|D')
  assert.equal(unpackQueue(packet, fresh).queue?.[id].unreviewed, 2)
  assert.deepEqual(unpackQueue(packet, first), original)
  const pending = packQueue({ ...original, queue: {}, nodes: [] }, first.a)
  assert.equal(unpackQueue(pending, first).queue?.[id].unreviewed, 3)
  assert.equal(unpackQueue(pending, fresh).queue?.[id].unreviewed, 4)
})
