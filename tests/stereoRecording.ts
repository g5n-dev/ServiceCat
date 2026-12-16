// Deterministic PCM16 recording, never captured from a device. The two
// handoffs are +200 ms and -100 ms. Reversing the roles gives one +100 ms.
export function stereoRecording() {
  const rate = 16000
  const samples = 2 * rate
  const file = Buffer.alloc(44 + samples * 4)
  file.write('RIFF')
  file.writeUInt32LE(file.length - 8, 4)
  file.write('WAVEfmt ', 8)
  file.writeUInt32LE(16, 16)
  file.writeUInt16LE(1, 20)
  file.writeUInt16LE(2, 22)
  file.writeUInt32LE(rate, 24)
  file.writeUInt32LE(rate * 4, 28)
  file.writeUInt16LE(4, 32)
  file.writeUInt16LE(16, 34)
  file.write('data', 36)
  file.writeUInt32LE(file.length - 44, 40)
  for (let i = 0; i < samples; i++) {
    const ms = (i * 1000) / rate
    const tone = (hz: number) => Math.round(12000 * Math.sin((2 * Math.PI * hz * i) / rate))
    if ((ms >= 100 && ms < 500) || (ms >= 1000 && ms < 1500)) file.writeInt16LE(tone(400), 44 + 4 * i)
    if ((ms >= 700 && ms < 900) || (ms >= 1400 && ms < 1800)) file.writeInt16LE(tone(600), 46 + 4 * i)
  }
  return file
}
