import type { Interruption, SpeechKind } from '../speech.ts'
import { resolveSpeech } from './voiceControl.ts'
import { Action, Evidence, InterruptMode } from './voiceFrames.ts'

const modes = { semantic: InterruptMode.Semantic, off: InterruptMode.Off, immediate: InterruptMode.Immediate }
const evidence = {
  onset: Evidence.Onset,
  empty: Evidence.Empty,
  backchannel: Evidence.Backchannel,
  stop: Evidence.Speech,
  correct: Evidence.Speech,
  normal: Evidence.Speech,
  pending: Evidence.Pending,
}
const actions = {
  [Action.Hold]: 'hold',
  [Action.Interrupt]: 'interrupt',
  [Action.Continue]: 'continue',
  [Action.Resume]: 'resume',
} as const
export function signalAction(mode: Interruption['mode'], kind: SpeechKind | 'onset' | 'empty') {
  return actions[resolveSpeech(modes[mode], evidence[kind])]
}

// A primary transcript can arrive before the arbiter (including guided
// routing). After selection or cancellation the slow lane is history-only.
export function speechVerdict(
  signal: AbortSignal,
  classify: (text: string) => { mode: Interruption['mode']; kind: SpeechKind },
  discard: () => void,
  resume: () => void,
) {
  let settled: { kind: SpeechKind | 'empty'; action: ReturnType<typeof signalAction> } | undefined
  return (text: string) => {
    if (signal.aborted || settled) return settled
    const { mode, kind } = classify(text)
    const action = signalAction(mode, text ? kind : 'empty')
    settled = { kind: text ? kind : 'empty', action }
    // Immediate stop was already issued on onset. Never clear later audio
    // when the delayed transcript of that same segment finally arrives.
    if (mode === 'semantic' && action === 'interrupt') discard()
    resume()
    return settled
  }
}
