import { SpeechGate, type Interruption } from '../speech.ts'
import { pcmWave } from './gateway.ts'

// PCM frame admission and VAD are independent of model, store and WebSocket.
export function simCapture(config: Interruption) {
  let gate = new SpeechGate(config)
  let frames: Buffer[] = []
  let started = false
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
  }
  function accept(data: Buffer, now: number) {
    credit = Math.min(2000, credit + now - lastFrame) - 20
    if (data.length !== 640 || credit < 0 || frames.length >= 1100) throw Error('Bad capture frame')
    lastFrame = now
    ++received
    let energy = 0
    for (let i = 0; i < 640; i += 2) energy += data.readInt16LE(i) ** 2
    const rms = Math.sqrt(energy / 320) / 32768
    // Never concatenate the ends of different sentences around an uplink gap.
    // Require a fresh quiet tail before the next utterance can produce an action.
    if (recovering) {
      silence = rms <= config.threshold ? silence + 20 : 0
      if (silence >= config.endMs) recovering = false
      return
    }
    const step = gate.sample(rms, received * 20)
    frames.push(data)
    if (step === 'start') {
      started = true
      return 'start'
    }
    if (!started && frames.length > Math.ceil(config.attackMs / 20) + 10) frames.shift()
    if (step !== 'submit' || !started) return
    const wav = pcmWave(frames.length * 640)
    frames.forEach((chunk, i) => chunk.copy(wav, 44 + i * 640))
    frames = []
    started = false
    return wav
  }
  return { accept, reset, live: () => performance.now() - lastFrame < 10000, count: () => received }
}
