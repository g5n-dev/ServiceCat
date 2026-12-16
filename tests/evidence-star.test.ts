import { test } from 'node:test'
import assert from 'node:assert/strict'
import { graphLink, changeLink, entityFilter, linkedReport, linkedRuns } from '../web/evidenceLinks.ts'
import type { RunInfo } from '../evidence.ts'

function run(name: string): RunInfo {
  return { run: name, revision: crypto.randomUUID(), id: crypto.randomUUID(), count: 1, sources: [], at: 1 }
}
const a = run('批次 1'),
  b = run('批次 2'),
  c = run('批次 3')
const id = 'b'.repeat(32)

test('星图只保留实体标识、名称、类型及有序批次版本，排除原始标签、来源和正文', () => {
  const source = { id, type: 'policy' as const, name: '保修', description: '正文' }
  const extra = { ...a, labels: ['别名'], sources: ['接口'] }
  const selection = graphLink(id, extra, b)
  assert.deepEqual(entityFilter(source), { id, type: 'policy', name: '保修' })
  assert.deepEqual(selection, {
    nodeId: id,
    primary: { run: a.run, revision: a.revision },
    secondary: { run: b.run, revision: b.revision },
  })
  extra.revision = 'changed'
  assert.equal(selection.primary.revision, a.revision)
})

test('星图单批和双批地址要求目录及报告的每一侧均为原批次，缺失、重建、顺序不同均拒绝', () => {
  const one = graphLink(id, a),
    two = graphLink(id, a, b)
  assert.deepEqual(linkedRuns(one, [b, a]), { run: a.run, other: '' })
  assert.deepEqual(linkedRuns(two, [c, b, a]), { run: a.run, other: b.run })
  for (const runs of [[a], [b], [a, run(b.run)], [run(a.run), b], []]) {
    assert.deepEqual(linkedRuns(two, runs), { run: '', other: '' })
  }
  assert.equal(linkedReport(one, { run: a }), true)
  assert.equal(linkedReport(one, { run: a, other: b }), false)
  assert.equal(linkedReport(two, { run: a, other: b }), true)
  for (const report of [
    { run: a },
    { run: b, other: a },
    { run: run(a.run), other: b },
    { run: a, other: run(b.run) },
  ]) {
    assert.equal(linkedReport(two, report), false)
  }
})

test('手选、交换、移除 B 不重签已绑定的版本，离开原批次后释放星图入口', () => {
  const single = graphLink(id, a)
  const pair = changeLink(single, a.run, b.run, [a, b, c])!
  assert.deepEqual(pair, graphLink(id, a, b))
  const replaced = [run(a.run), run(b.run), c]
  assert.deepEqual(changeLink(pair, b.run, a.run, replaced), graphLink(id, b, a))
  assert.deepEqual(changeLink(pair, c.run, a.run, replaced), graphLink(id, c, a))
  assert.deepEqual(changeLink(pair, a.run, '', replaced), single)
  assert.equal(changeLink(single, c.run, '', replaced), undefined)
  assert.equal(changeLink(single, a.run, 'unknown', replaced), undefined)
})
