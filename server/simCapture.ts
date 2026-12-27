import { SpeechGate, type Interruption } from '../speech.ts'
import { pcmWave } from './pcm.ts'

// PCM frame admission and VAD are independent of model, store and WebSocket.
export function simCapture(config: Interruption) {
  let gate = new SpeechGate(config)
  let frames: Buffer[] = []
  let started = false
  let writer: ((frame: Buffer) => void) | undefined
  let tap: typeof writer
  let forwarded = 0
  let received = 0
  let lastFrame = performance.now(),
    credit = 2000
  let recovering = false,
    silence = 0
  function reset(next: Interruption, gap = false) {
    recovering ||= started || gap
    config = next
    silence = 0
    gate = new SpeechGate(config)
    started = false
    frames = []
    writer = undefined
    tap = undefined
    forwarded = 0
  }
  // Switch one live segment from buffered WAV collection to a single
  // ordered writer, including the quiet prefix and the onset frames.
  function observe(write: (frame: Buffer) => void) {
    if (!started || tap || writer) throw Error('No unclaimed capture')
    tap = write
    for (const frame of frames) write(frame)
  }
  function forward(write: (frame: Buffer) => void) {
    if (!started || writer) throw Error('No unclaimed capture')
    writer = write
    const prefix = frames
    frames = []
    forwarded = prefix.length
    for (const frame of prefix) {
      if (writer !== write) break
      write(frame)
    }
  }
  function snapshot() {
    if (!frames.length || writer) throw Error('Capture no longer buffered')
    const wav = pcmWave(frames.length * 640)
    frames.forEach((chunk, i) => chunk.copy(wav, 44 + i * 640))
    return wav
  }
  function accept(data: Buffer, now: number) {
    credit = Math.min(2000, credit + now - lastFrame) - 20
    if (data.length !== 640 || credit < 0 || forwarded + frames.length >= 1100)
      throw Error('Bad capture frame')
    lastFrame = now
    ++received
    let energy = 0
    for (let i = 0; i < 640; i += 2) {
      const sample = (((data[i + 1] << 8) | data[i]) << 16) >> 16
      energy += sample * sample
    }
    const rms = Math.sqrt(energy / 320) / 32768
    // Never concatenate the ends of different sentences around an uplink gap.
    // Require a fresh quiet tail before the next utterance can produce an action.
    if (recovering) {
      silence = rms <= config.threshold ? silence + 20 : 0
      if (silence >= config.endMs) recovering = false
      return
    }
    const step = gate.sample(rms, received * 20)
    tap?.(data)
    if (step === 'submit') tap = undefined
    if (writer) {
      forwarded++
      writer(data)
      if (step !== 'submit' || !started) return
      writer = undefined
      forwarded = 0
      started = false
      return 'streamed'
    }
    frames.push(data)
    if (step === 'start') {
      started = true
      return 'start'
    }
    if (!started && frames.length > Math.ceil(config.attackMs / 20) + 10) frames.shift()
    if (step !== 'submit' || !started) return
    const wav = snapshot()
    frames = []
    started = false
    return wav
  }
  return {
    accept,
    reset,
    forward,
    observe,
    snapshot,
    live: () => performance.now() - lastFrame < 10000,
    count: () => received,
  }
}
