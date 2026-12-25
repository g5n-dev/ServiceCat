import assert from 'node:assert/strict'
import { test } from 'node:test'
import { semanticIndex, privateEncoder, type EmbeddingHit } from '../server/knowledgeEmbedding.ts'

// Deliberately dense reference. Reproduce Float32 token loading, addition and
// normalization before the ascending double-precision cosine accumulation.
function bruteForce(vectors: Record<string, number[]>, threshold: number) {
  const labels = new Map<string, Set<number>>()
  function unit(text: string) {
    const value = new Float32Array(vectors[text[0]].length)
    for (const token of new Set(text)) {
      const row = vectors[token]
      for (let i = 0; i < value.length; i++) value[i] += Math.fround(row[i])
    }
    const norm = Math.sqrt(value.reduce((sum, v) => sum + v * v, 0))
    if (norm < 1e-8) return
    return value.map((n) => n / norm)
  }
  function search(text: string) {
    const hits = new Map<number, EmbeddingHit>()
    const q = unit(text)
    if (!q) return hits
    for (const [name, ids] of labels) {
      const v = unit(name)
      if (!v) continue
      const score = v.reduce((sum, x, i) => sum + x * q[i], 0)
      if (score + 1e-7 < threshold) continue
      const cosine = Math.min(1, score)
      for (const id of ids)
        if ((hits.get(id)?.cosine ?? 0) < cosine) hits.set(id, { model: 'private', cosine })
    }
    return hits
  }
  return { labels, search }
}

test('多词、正负权重和混合稠密行与逐维穷举完全一致，更新保留命中顺序', () => {
  let seed = 7937
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  for (const dim of [127, 128, 257, 512]) {
    const vectors: Record<string, number[]> = {}
    const names = Array.from({ length: 80 }, (_, i) => String.fromCharCode(0x7000 + i))
    names.forEach((name, i) => {
      const values = Array<number>(dim).fill(0)
      // Force heavy overlap and signed cancellation in addition to dense rows.
      if (i % 9 === 0) for (let k = 0; k < dim; k++) values[k] = random() - 0.5
      else for (let j = 0; j <= i % 4; j++) values[Math.floor(random() * 12)] = random() - 0.5
      vectors[name] = values
    })
    const threshold = 0.5
    const index = semanticIndex<number>({ version: 1, threshold, vectors })
    const { labels, search } = bruteForce(vectors, threshold)
    function add(id: number, name: string) {
      index.add(id, [name])
      const ids = labels.get(name) ?? new Set<number>()
      ids.add(id)
      labels.set(name, ids)
    }
    names.forEach((name, i) => {
      add(i, name)
      if (i % 4 === 0) add(i + 100, name)
      add(i, name + names[(i + 5) % names.length])
    })
    const check = (query: string) => assert.deepEqual([...index.search(query)], [...search(query)])
    for (const name of names) check(name)
    check(names.filter((_, i) => i % 9).join(''))
    for (let i = 0; i < 60; i++) {
      const id = Math.floor(random() * names.length)
      const name = names[id]
      index.remove(id, [name])
      const ids = labels.get(name)
      ids?.delete(id)
      if (!ids?.size) labels.delete(name)
      check(name + names[(id + 5) % names.length])
      add(id, name)
      check(name + name + names[Math.floor(random() * names.length)])
    }
  }
})

const vector = (...values: number[]) => [...values, ...Array<number>(256 - values.length).fill(0)]
test('首个同号维度只做去重，负权重可推翻命中，平分按标签插入顺序', () => {
  const vectors = {
    甲: vector(0, -1),
    乙: vector(1),
    丙: vector(1, -1),
    丁: vector(1, 1),
    戊: vector(-1, 1),
    己: vector(1, -1, 0.01, 0.01, 0.01),
    庚: vector(0, 0, -1),
  }
  const index = semanticIndex<string>({ version: 1, threshold: 0.5, vectors })
  for (const name of Object.keys(vectors)) index.add(name, [name])
  const keys = (q: string) => [...index.search(q).keys()]
  assert.deepEqual(keys('丙'), ['甲', '乙', '丙', '己'])
  assert.deepEqual(keys('丙戊'), [])
  assert.deepEqual(keys('庚'), ['庚'])
  for (const name of ['甲', '乙', '丁', '戊', '庚', '己']) index.remove(name, [name])
  assert.deepEqual(keys('丙'), ['丙'])
  index.add('甲', ['甲'])
  assert.deepEqual(keys('丙'), ['丙', '甲'])
  index.remove('丙', ['丙'])
  index.remove('甲', ['甲'])
  assert.equal(index.ready(), false)
})

test('首项异号也能入选，拒绝的查询不会污染下次检索，导出保留完整维度', () => {
  const vectors = { 甲: vector(1, -2), 乙: vector(-1, -2), 丙: vector(-4, -2), 丁: vector(-5, 0) }
  const pack = { version: 1, threshold: 0.5, vectors }
  const index = semanticIndex<string>(pack)
  index.add('positive', ['乙'])
  index.add('cancelled', ['丙'])
  assert.equal(index.search('丁未知').size, 0)
  assert.deepEqual([...index.search('甲').keys()], ['positive'])
  assert.deepEqual(privateEncoder(pack)?.vectors.get('乙'), Float32Array.from(vectors.乙))
})

test('保护字面限定词和正阈值容差，单元素桶仍然复核余弦', () => {
  const vectors = {
    型号a1: vector(3, 4),
    型号a2: vector(3, 4),
    查询a1: vector(1),
    查询a2: vector(-1),
    会员: vector(1),
    门店: vector(1),
  }
  for (const threshold of [0.6000001, 0.6000002]) {
    const index = semanticIndex<string>({ version: 1, threshold, vectors })
    for (const name of ['型号a1', '型号a2', '会员']) index.add(name, [name])
    assert.deepEqual([...index.search('查询Ａ１').keys()], threshold === 0.6000001 ? ['型号a1'] : [])
    assert.equal(index.search('查询a2').size, 0)
    assert.equal(index.search('门店').size, 0)
  }
})

test('压缩后仍按原始维度限制容量，越界时清空全部向量', () => {
  const dim = 2048
  const names = Array.from({ length: 32 }, (_, i) => String.fromCharCode(0x7000 + i))
  const row = Array<number>(dim).fill(0)
  row[dim - 1] = -1
  const vectors = Object.fromEntries(names.map((name) => [name, row]))
  const index = semanticIndex<number>({ version: 1, threshold: 1, vectors })
  const pairs = names.flatMap((a) => names.map((b) => a + b))
  const max = Math.floor(2_000_000 / dim)
  index.add(0, pairs.slice(0, max))
  assert.equal(index.search(names[0]).size, 1)
  index.add(1, [pairs[max]])
  assert.equal(index.status(), 'capacity')
  assert.equal(index.ready(), false)
  index.remove(0, pairs)
  index.add(2, [names[1]])
  assert.equal(index.search(names[0]).size, 0)
})
