import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendPcm, pcmAppender } from '../server/pcm.ts'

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

test('逐帧上行 · 16k 即发、24k 只等一帧，复用非对齐输入缓冲与整段结果逐字节一致', () => {
  for (const rate of [16000, 24000] as const) {
    for (const frames of [1, 2, 5, 6, 1000]) {
      const pcm = Buffer.alloc(frames * 640)
      for (let i = 0; i < pcm.length / 2; i++) pcm.writeUInt16LE((i * 42337 + i * i) & 0xffff, i * 2)
      for (let i = 640; i < pcm.length; i += 640) {
        pcm.writeInt16LE(-32768, i - 2)
        pcm.writeInt16LE(32767, i)
      }
      const reference: Buffer[] = []
      appendPcm(pcm, rate, (block) => reference.push(Buffer.from(block, 'base64')))
      const packets: Buffer[] = []
      const input = pcmAppender(rate, (block) => packets.push(Buffer.from(block, 'base64')))
      const reusable = Buffer.alloc(641).subarray(1)
      for (let i = 0; i < frames; i++) {
        pcm.copy(reusable, 0, i * 640, (i + 1) * 640)
        input.push(reusable)
        reusable.fill(0)
        assert.equal(packets.length, rate === 16000 ? i + 1 : i)
      }
      input.finish()
      input.finish()
      assert.equal(packets.length, frames)
      assert.ok(packets.every((packet) => packet.length === rate / 25))
      assert.deepEqual(Buffer.concat(packets), Buffer.concat(reference))
      assert.throws(() => input.push(reusable), /finished/)
    }
  }
})

test('逐帧上行 · 非 20ms 帧拒绝发送，空流收尾不写入', () => {
  const stream = pcmAppender(24000, () => assert.fail('unexpected packet'))
  for (const bytes of [0, 638, 639, 641, 1280]) assert.throws(() => stream.push(Buffer.alloc(bytes)))
  stream.finish()
})
