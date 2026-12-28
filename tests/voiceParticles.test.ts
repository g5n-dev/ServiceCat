import assert from 'node:assert/strict'
import { test } from 'node:test'
import { particleSequence, makeCloud, paintCloud } from '../web/voiceParticles.ts'

// Node has no canvas Path2D; the cloud buckets into Path2D paths, so provide a
// no-op stand-in that mirrors the browser global for the duration of the test.
class StubPath2D {
  moveTo() {}
  arc() {}
}
;(globalThis as unknown as { Path2D: typeof StubPath2D }).Path2D = StubPath2D

interface FakeCtx {
  calls: { alpha: number; fills: number }
  globalAlpha: number
  fill(): void
}
function fakeCtx(): FakeCtx {
  const calls = { alpha: 0, fills: 0 }
  return {
    calls,
    globalAlpha: 0,
    fill() {
      calls.fills += 1
      calls.alpha = this.globalAlpha
    },
  }
}

test('particleSequence is deterministic for a fixed seed and differs by seed', () => {
  const a = particleSequence(7)
  const b = particleSequence(7)
  for (let i = 0; i < 20; i++) assert.equal(a(), b())
  const c = particleSequence(99)
  assert.notEqual(particleSequence(7)(), c())
})

test('makeCloud keeps specks inside the unit sphere bounds', () => {
  const cloud = makeCloud()
  assert.equal(cloud.length, 4800)
  for (const dot of cloud) {
    assert.ok(dot.y >= -1 && dot.y <= 1, 'y stays in [-1, 1]')
    assert.ok(dot.distance >= 0 && dot.distance <= 1.15, 'distance stays in the cloud band')
    assert.ok(dot.drift > 0 && dot.mass > 0 && dot.phase >= 0 && dot.phase <= 2 * Math.PI)
  }
})

test('paintCloud draws eight depth buckets without throwing at idle and active energy', () => {
  const cloud = makeCloud()
  for (const [size, radius, time, energy] of [
    [120, 38, 0, 0],
    [310, 80, 1.2, 0.3],
    [310, 80, 4.7, 0],
  ] as const) {
    const ctx = fakeCtx()
    paintCloud(ctx as unknown as CanvasRenderingContext2D, cloud, size, radius, time, energy)
    assert.equal(ctx.calls.fills, 8, 'one fill per depth bucket')
  }
})
