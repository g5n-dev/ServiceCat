import { readFileSync } from 'node:fs'
import type { Action, Admission, Evidence, Frame, InterruptMode, Stage } from './voiceFrames.ts'

// One stateless Rust processor shared by all calls. Only integer control
// frames cross this boundary. PCM, authorization and data stay with the host.
const wasm = new WebAssembly.Module(readFileSync(new URL('../voice/pipeline.wasm', import.meta.url)))
export const {
  step,
  admit,
  resolve_speech: resolveSpeech,
} = new WebAssembly.Instance(wasm).exports as {
  resolve_speech(mode: InterruptMode, evidence: Evidence): Action
  step(stage: Stage, frame: Frame): Stage
  admit(current: number, retiring: number): Admission
}
