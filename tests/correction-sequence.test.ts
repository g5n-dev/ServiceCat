import assert from 'node:assert/strict'
import { test } from 'node:test'
import { correctionFor } from '../intentDiscovery.ts'
import { sequenceSeparator } from '../routing.ts'

const join = (list: string[]) => list.join(sequenceSeparator)

// Independent oracle: enumerate edits to the expected route that would
// reproduce the observation. Repeated types cannot justify a new keyword.
function singleTarget(wanted: string[], observed: string[]) {
  if (wanted.length === 1) return observed.includes(wanted[0]) ? undefined : wanted[0]
  for (const [i, type] of wanted.entries()) {
    if (observed.includes(type)) continue
    const candidate = wanted.slice()
    if (wanted.length === observed.length) candidate[i] = observed[i]
    else candidate.splice(i, 1)
    if (join(candidate) === join(observed)) return type
  }
}

test('穷举 14400 对含重复的路径，归类建议仅来自一次可定位的缺失或替换', () => {
  const paths: string[][] = []
  function build(prefix: string[]) {
    if (prefix.length) paths.push(prefix)
    if (prefix.length < 4)
      for (const type of ['order', 'order.refund', 'order.refund:status']) build([...prefix, type])
  }
  build([])
  assert.equal(paths.length, 120)
  for (const wanted of paths)
    for (const observed of paths) {
      const result = correctionFor(join(wanted), observed)
      const same = wanted.length === 1 ? wanted[0] === observed[0] : join(wanted) === join(observed)
      const detail = JSON.stringify({ wanted, observed })
      assert.equal(!result, same, detail)
      assert.equal(result?.target, singleTarget(wanted, observed), detail)
      if (result?.target) assert.ok(result.kind === 'replace' || result.kind === 'missing', detail)
    }
})

test('手工期望沿用路由格式上限，保留嵌套标识并区分未识别与错识别', () => {
  const valid = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'a.b:part-2']
  for (const invalid of ['', 'a → ', 'a -> b', 'x'.repeat(129), join([...valid, 'i'])])
    assert.equal(correctionFor(invalid, ['a']), undefined)
  for (const actual of [valid.slice(0, 7), [...valid.slice(0, 7), 'unknown']])
    assert.deepEqual(correctionFor(join(valid), actual), { kind: 'missing', target: valid[7] })
  assert.deepEqual(correctionFor(join(valid), [...valid.slice(0, 7), 'h']), {
    kind: 'replace',
    target: valid[7],
  })
  assert.deepEqual(correctionFor('a', []), { kind: 'missing', target: 'a' })
  assert.deepEqual(correctionFor(join(valid), []), { kind: 'missing' })
})
