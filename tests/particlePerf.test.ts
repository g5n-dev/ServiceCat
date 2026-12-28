import assert from 'node:assert/strict'
import { test } from 'node:test'
import { attributeGaps, type Longtask } from '../web/particlePerf.ts'

const longtask: Longtask = { start: 100, dur: 80, name: 'Task' }

test('gaps at or below 50ms are always suspended even when inside a longtask', () => {
  const gaps = [{ t: 150, delta: 20 }]
  const out = attributeGaps(gaps, [longtask])
  assert.equal(out[0].kind, 'suspended')
  assert.equal(out[0].longtask, undefined)
})

test('a gap overlapping a longtask is attributed blocked with the longtask duration', () => {
  // Gap [100, 160] sits fully inside the longtask [100, 180]; delta exceeds the
  // 50ms long-task threshold so it is eligible to be blocked.
  const gaps = [{ t: 160, delta: 60 }]
  const out = attributeGaps(gaps, [longtask])
  assert.equal(out[0].kind, 'blocked')
  assert.equal(out[0].longtask, 80)
})

test('a gap touching a longtask edge is still blocked; a non-overlapping gap stays suspended', () => {
  // Edge overlap: gap [120, 180] meets the longtask end at 180.
  const edge = attributeGaps([{ t: 180, delta: 60 }], [longtask])
  assert.equal(edge[0].kind, 'blocked')

  // Clean miss: gap [200, 260] lies after the longtask ends at 180.
  const miss = attributeGaps([{ t: 260, delta: 60 }], [longtask])
  assert.equal(miss[0].kind, 'suspended')
  assert.equal(miss[0].longtask, undefined)
})

test('blocked branch reaches several real longtasks without collapsing to suspended', () => {
  const gaps = [
    { t: 140, delta: 60 }, // overlaps [100, 180]
    { t: 260, delta: 60 }, // misses the first
    { t: 340, delta: 60 }, // inside a second longtask [300, 360]
  ]
  const out = attributeGaps(gaps, [
    longtask,
    { start: 300, dur: 60, name: 'Task2' },
  ])
  assert.deepEqual(out.map((g) => g.kind), ['blocked', 'suspended', 'blocked'])
  assert.equal(out[2].longtask, 60)
})
