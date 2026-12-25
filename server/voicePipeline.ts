import { readFileSync } from 'node:fs'
import type { Session, State } from '../shared.ts'
import type { SimDevice, VoiceGuidance } from '../sim.ts'
import type { RealtimeGate, RealtimeGuidance } from './realtimeGate.ts'
import type { Guidance } from './voiceGuidance.ts'
import { transcriptKey } from '../speech.ts'
import { Frame, Stage } from './voiceFrames.ts'
import { canUseRealtime, eligible } from './voicePolicy.ts'

// One stateless Rust processor shared by all calls. Only integer control
// frames cross this boundary. PCM, authorization and data stay with the host.
const wasm = new WebAssembly.Module(readFileSync(new URL('../voice/pipeline.wasm', import.meta.url)))
const step = new WebAssembly.Instance(wasm).exports.step as (stage: Stage, frame: Frame) => Stage

export type Processors = {
  guide?: (session: Session, text: string, early: boolean) => Guidance | undefined
  onTranscript?: (text: string) => void
}

function start(device: SimDevice, state: State, session: Session) {
  if (session.status === 'human') return Frame.Human
  if (device.engine === 'parallel') return eligible(device, state, session) ? Frame.Parallel : Frame.Cascade
  if (device.engine === 'cascade') return Frame.Cascade
  if (device.realtimeRouting === 'guided') return Frame.Guided
  if (device.realtimeRouting === 'intent') return Frame.Intent
  return Frame.Direct
}

export function voicePipeline(
  device: SimDevice,
  state: State,
  session: Session,
  signal: AbortSignal,
  processors: Processors,
) {
  signal.throwIfAborted()
  const initial = step(Stage.Idle, start(device, state, session))
  let stage = initial
  function push(frame: Frame) {
    stage = step(stage, signal.aborted ? Frame.Interrupt : frame)
    signal.throwIfAborted()
    if (stage === Stage.Stopped) throw Error('Invalid voice frame')
    return stage
  }
  const controlled = initial === Stage.Inspect || initial === Stage.Consult
  const gate = controlled ? control(initial === Stage.Consult) : undefined

  // This state lives only until the winner is selected. No turn stores a
  // processor, prompt, transcript draft or closure over the workspace.
  let draft: Guidance | undefined
  let evidence: VoiceGuidance | undefined
  let final = ''
  function control(guided: boolean) {
    const last = session.messages.at(-1)
    const length = session.messages.length
    const agent = session.agentId
    const stable = () =>
      !signal.aborted &&
      session.status === 'active' &&
      session.agentId === agent &&
      session.messages.length === length &&
      session.messages.at(-1) === last
    let preview = ''
    let attempts = 0
    let instruction: RealtimeGuidance | undefined
    function prepare(text: string, early: boolean) {
      if (!processors.guide || !stable()) return
      const before = performance.now()
      const result = processors.guide(session, text, early)
      if (!result || (early && !result.steps.some((s) => s === 'order' || s === 'logistics'))) return
      draft = result
      evidence = {
        steps: result.steps,
        status: 'fallback',
        durationMs: Math.round(performance.now() - before),
        ...(early && { early: true }),
      }
      if (early) preview = transcriptKey(text)
      push(early ? Frame.Preview : Frame.Context)
      instruction = {
        instructions: result.instructions,
        current: () => stable() && result.current(final || undefined),
        confirmed: () => push(Frame.Confirm),
      }
      return instruction
    }
    const evaluate: RealtimeGate = (text) => {
      final = text
      processors.onTranscript?.(text)
      if (instruction) {
        if (!stable() || transcriptKey(text) !== preview) return false
        push(Frame.Context)
        return instruction
      }
      if (stable()) {
        if (guided) {
          const result = prepare(text, false)
          if (result) return result
        } else if (canUseRealtime(device, state, session, text)) {
          push(Frame.Eligible)
          return true
        }
      }
      push(Frame.Workspace)
      return false
    }
    if (guided)
      evaluate.preview = (partial) => {
        // Bound local lookups even if a provider splits a long numeric
        // input into one delta per digit. The final always has its own check.
        if (stage !== Stage.Consult || attempts >= 16 || !/\d{3}/.test(partial)) return
        attempts++
        return prepare(partial, true)
      }
    return { evaluate, stable }
  }
  return {
    initial,
    push,
    gate: gate?.evaluate,
    redirect(text: string) {
      if (!gate || !text.trim() || text.length > 12000 || (final && final !== text))
        throw Error('Unexpected realtime redirect')
      if (!final) processors.onTranscript?.(text)
      if (stage !== Stage.Workspace) push(Frame.Fallback)
      if (stage !== Stage.Workspace) throw Error('Missing transcript decision')
    },
    admit(text: string) {
      if (
        gate &&
        (stage !== Stage.Generate ||
          !text ||
          text !== final ||
          !gate.stable() ||
          !(draft ? draft.current(text) : canUseRealtime(device, state, session, text)))
      )
        return false
      push(Frame.Native)
      if (evidence) evidence.status = 'applied'
      return true
    },
    take() {
      push(Frame.Take)
      return evidence
    },
    dispatch() {
      return evidence?.status === 'applied' ? draft?.dispatch : undefined
    },
  }
}
export type VoicePipeline = ReturnType<typeof voicePipeline>
