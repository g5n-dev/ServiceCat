import assert from 'node:assert/strict'
import { test } from 'node:test'
import { graph, sky } from '../web/knowledgeLayout.ts'
import type { Ontology, OntologyNode } from '../ontology.ts'

function entity(id: string, status?: OntologyNode['status']): OntologyNode {
  return { id, source: 'manual', type: 'product', name: '银杉耳机型号 ' + id, status }
}
function link(from: string, to: string) {
  return { id: from + '/' + to, type: 'requires', source: 'manual', from, to } as const
}
function network(direct: number, extra: number) {
  const data: Ontology = { nodes: [entity('focus'), entity('island')], edges: [], truncated: false }
  for (let i = 0; i < direct; i++) {
    data.nodes.push(entity('n' + i))
    data.edges.push(i % 2 ? link('n' + i, 'focus') : link('focus', 'n' + i))
    for (let j = 0; j < extra; j++) {
      const key = i + '.' + j
      data.nodes.push(entity(key))
      data.edges.push(link(key, 'n' + i))
    }
  }
  return graph(data)
}

test('孤立、平行、多跳、残缺关系按真实邻接绘图，治理视图仅标记有依据的状态', () => {
  const manual = entity('island')
  const map = graph({
    nodes: [
      manual,
      entity('A'),
      entity('B'),
      entity('C', 'modified'),
      entity('D', 'disabled'),
      entity('E', 'draft'),
    ],
    edges: [
      link('A', 'B'),
      link('B', 'A'),
      link('C', 'B'),
      link('D', 'C'),
      link('D', 'missing'),
      link('A', 'A'),
    ],
    truncated: false,
  })
  const alone = sky(map, manual, 960, 600)
  assert.equal(alone.points.length, 1)
  assert.equal(alone.lines.length, 0)
  assert.deepEqual(Object.fromEntries(map.review), {
    island: '未关联',
    C: '有新草稿',
    D: '已停用',
    E: '未发布',
  })
  const focus = map.byId.get('A')!
  const chart = sky(map, focus, 960, 600)
  assert.equal(chart.count, 1)
  assert.equal(map.adjacent.get('A')!.length, 2)
  assert.deepEqual(
    chart.points.map((p) => p.node.id),
    ['A', 'B', 'C'],
  )
  assert.equal(chart.lines.length, 2)
  assert.deepEqual(
    chart.lines.map((l) => [l.edge.from, l.edge.to, l.parent]),
    [
      ['A', 'B', undefined],
      ['C', 'B', 'B'],
    ],
  )
  assert.deepEqual(
    sky(map, focus, 960, 600, true).points.map((p) => p.node.id),
    ['A', 'B'],
  )
})

test('星图所有可见实体可追溯到中心，密集图有上限，窄屏和桌面标签不盖住节点', () => {
  for (const [direct, extra] of [
    [1, 19],
    [3, 0],
    [4, 4],
    [6, 30],
    [9, 0],
    [11, 3],
    [20, 1],
    [350, 4],
  ]) {
    const map = network(direct, extra)
    const f = map.byId.get('focus')!
    for (const [w, h] of [
      [238, 435],
      [276, 435],
      [344, 435],
      [473, 435],
      [605, 490],
      [701, 490],
      [958, 621],
      [1520, 830],
    ]) {
      const scene = sky(map, f, w, h)
      const context = JSON.stringify({ direct, extra, w, h })
      assert.deepEqual(scene, sky(map, f, w, h))
      assert.equal(scene.count, direct)
      assert.ok(scene.points.length <= (w < 470 ? 11 : w < 650 ? 16 : 22))
      assert.equal(scene.lines.length, scene.points.length - 1)
      assert.ok(scene.labels.get('focus')?.text)
      const drawn = new Set(scene.points.map((p) => p.node.id))
      assert.ok(!drawn.has('island'))
      for (const l of scene.lines) {
        assert.ok(drawn.has(l.target))
        assert.ok(drawn.has(l.edge.from) && drawn.has(l.edge.to))
        assert.ok(!l.parent || drawn.has(l.parent))
        assert.doesNotMatch(l.d, /NaN|Infinity/)
      }
      for (const node of scene.points) {
        assert.ok(node.level <= 2 && node.x >= node.r && node.x <= w - node.r)
        assert.ok(node.y >= 56 && node.y < h - 40)
        for (const other of scene.points)
          if (node !== other)
            assert.ok(Math.hypot(node.x - other.x, node.y - other.y) > node.r + other.r + 6, context)
        const label = scene.labels.get(node.node.id)
        if (!label) continue
        assert.ok(label.y + node.y > 54 && label.y + node.y < h - 39)
        for (const other of scene.points)
          assert.ok(Math.hypot(node.x + label.x - other.x, node.y + label.y - other.y) > other.r + 6, context)
      }
    }
  }
})

test('紧凑布局里反复缩短中英文混合标签时始终保留完整码点', () => {
  const map = network(6, 4)
  for (const n of map.byId.values()) n.name = ('🎧' + n.id + '🌟银杉耳机').repeat(12)
  const focus = map.byId.get('focus')!
  let shortened = 0
  for (const w of [238, 276, 390, 469, 470, 649, 650, 800]) {
    const scene = sky(map, focus, w, 435)
    for (const [id, label] of scene.labels) {
      if (!label?.text) continue
      const text = label.text.replace(/…$/u, '')
      assert.ok(map.byId.get(id)!.name.startsWith(text))
      assert.ok(!/[\ud800-\udfff]/u.test(text))
      if (label.text.endsWith('…')) shortened++
    }
  }
  assert.ok(shortened >= 8)
})
