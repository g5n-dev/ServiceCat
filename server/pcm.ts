// A zero-filled mono S16LE WAV, shared by the silent probe and SIM capture.
export function pcmWave(length: number, rate = 16000) {
  const data = Buffer.alloc(length + 44)
  data.write('RIFF')
  data.writeUInt32LE(length + 36, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(1, 22)
  data.writeUInt32LE(rate, 24)
  data.writeUInt32LE(rate * 2, 28)
  data.writeUInt16LE(2, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(length, 40)
  return data
}

// Input and output are signed, little-endian, mono PCM16. Convert only the
// current 100 ms block. The third sample looks ahead into the next block.
export const pcm24Mime = 'audio/pcm;rate=24000'
const blockSamples = 1600

export function appendPcm(pcm: Buffer, rate: 16000 | 24000, append: (b64: string) => void) {
  if (!pcm.length || pcm.length % 2) throw Error('PCM16 sample boundary')
  if (rate === 16000) {
    for (let i = 0; i < pcm.length; i += blockSamples * 2)
      append(pcm.toString('base64', i, i + blockSamples * 2))
    return
  }
  const samples = pcm.length / 2
  const input = new DataView(pcm.buffer, pcm.byteOffset, pcm.length)
  const scratch = Buffer.allocUnsafe(Math.min(samples, blockSamples) * 3)
  const out = new DataView(scratch.buffer, scratch.byteOffset, scratch.length)
  for (let start = 0; start < samples; start += blockSamples) {
    const end = Math.min(start + blockSamples, samples)
    const offset = interpolateBlock(input, out, start, end, samples)
    append(scratch.toString('base64', 0, offset))
  }
}

// Keep the 3:2 kernel identical for framed capture and whole WAV submission.
function interpolateBlock(input: DataView, out: DataView, start: number, end: number, samples: number) {
  let offset = 0
  for (let i = start; i < end; i += 2) {
    const a = input.getInt16(i * 2, true)
    out.setInt16(offset, a, true)
    offset += 2
    if (i + 1 >= end) break
    const b = input.getInt16(i * 2 + 2, true)
    const c = i + 2 < samples ? input.getInt16(i * 2 + 4, true) : b
    // 3:2 interpolation at source positions i, i + 2/3 and i + 4/3.
    out.setInt16(offset, Math.round((a + 2 * b) / 3), true)
    out.setInt16(offset + 2, Math.round((2 * b + c) / 3), true)
    offset += 4
  }
  return offset
}

// One 20 ms frame contains 320 mono samples. On the 24 kHz path only
// the final interpolated sample depends on the next frame. Retain a single
// reusable output block, never the supplied frame or an entire utterance.
export function pcmAppender(rate: 16000 | 24000, append: (b64: string) => void) {
  const frameBytes = 640
  const scratch = rate === 24000 ? Buffer.allocUnsafe((frameBytes * 3) / 2) : undefined
  const out = scratch && new DataView(scratch.buffer, scratch.byteOffset, scratch.length)
  let tail: number | undefined
  let finished = false
  return {
    push(frame: Buffer) {
      if (finished) throw Error('PCM input finished')
      if (frame.length !== frameBytes) throw Error('Bad capture frame')
      if (!scratch || !out) {
        append(frame.toString('base64'))
        return
      }
      const input = new DataView(frame.buffer, frame.byteOffset, frame.length)
      if (tail !== undefined) {
        out.setInt16(scratch.length - 2, Math.round((2 * tail + input.getInt16(0, true)) / 3), true)
        append(scratch.toString('base64'))
      }
      // The kernel clamps the last sample until another frame arrives.
      // finish() can therefore emit this block unchanged.
      interpolateBlock(input, out, 0, frameBytes / 2, frameBytes / 2)
      tail = input.getInt16(frameBytes - 2, true)
    },
    finish() {
      if (finished) return
      finished = true
      if (scratch && tail !== undefined) append(scratch.toString('base64'))
    },
  }
}
