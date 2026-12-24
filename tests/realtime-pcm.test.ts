import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendPcm } from '../server/pcm.ts'

// Compare raw integer bytes, including offset and packet seams. Nothing is played.
test('实时输入 · 按块插值与原整段样本逐字节一致，包括奇数样本、非对齐切片和包边界', () => {
  for (const samples of [1, 2, 3, 1599, 1600, 1601, 1602, 3199, 3200, 3201, 320000]) {
    const source = Buffer.alloc(samples * 2 + 1).subarray(1)
    for (let i = 0; i < samples; i++) source.writeUInt16LE((i * 42337 + i * i) & 0xffff, i * 2)
    const native: Buffer[] = [],
      up: Buffer[] = []
    appendPcm(source, 16000, (b) => native.push(Buffer.from(b, 'base64')))
    appendPcm(source, 24000, (b) => up.push(Buffer.from(b, 'base64')))
    assert.deepEqual(Buffer.concat(native), source)
    assert.ok(up.every((b) => b.length <= 4800))
    const target = Buffer.concat(up)
    assert.equal(target.length, Math.floor(samples * 1.5) * 2)
    for (let j = 0; j < target.length / 2; j++) {
      const i = Math.floor((j * 2) / 3)
      const a = source.readInt16LE(i * 2),
        b = source.readInt16LE(2 * Math.min(i + 1, samples - 1))
      assert.equal(target.readInt16LE(j * 2), Math.round(a + ((b - a) * ((j * 2) % 3)) / 3) || 0)
    }
  }
  assert.throws(() => appendPcm(Buffer.alloc(3), 24000, () => {}))
})
