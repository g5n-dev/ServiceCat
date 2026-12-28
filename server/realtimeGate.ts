import { transcriptKey } from '../speech.ts'

export type RealtimeGuidance = { instructions: string; current: () => boolean; confirmed?: () => void }
export type RealtimeGate = ((transcript: string) => boolean | RealtimeGuidance) & {
  preview?: (partial: string) => RealtimeGuidance | undefined
  budget?: { deadline: number; expired: boolean }
}
type Wire = {
  update: (instructions: string) => void
  create: () => void
  discard: () => void
}
type Confirmation = RealtimeGuidance & { timer: NodeJS.Timeout; deadline: number }
const confirmationMs = 750

function current(check: () => boolean) {
  try {
    return check() === true
  } catch {
    return false
  }
}

// One private candidate per input. Protocol promotion never executes a tool,
// submits audio, or starts a second generation after a changed transcript.
export function realtimeGate(gate: RealtimeGate, base: string, wire: Wire) {
  let partial = gate.preview ? '' : undefined
  let candidate: { key: string; guidance: RealtimeGuidance } | undefined
  let pending: Confirmation | undefined
  let beforePlayback: (() => boolean) | undefined
  let audioTimer: NodeJS.Timeout | undefined
  let awaitingAudio = false
  let committed = false,
    discarded = false,
    closed = false

  function clearConfirmation() {
    if (pending) clearTimeout(pending.timer)
    pending = undefined
  }
  function discard() {
    if (closed || discarded) return
    discarded = true
    clearTimeout(audioTimer)
    clearConfirmation()
    candidate = partial = beforePlayback = undefined
    wire.discard()
  }
  // Expiry cancels only native generation. The wire stays open until it
  // receives the authoritative transcript or the input itself fails.
  function expired() {
    if (!gate.budget || performance.now() < gate.budget.deadline) return false
    gate.budget.expired = true
    discard()
    return true
  }
  function boundAudio() {
    if (closed || discarded || !gate.budget || expired() || audioTimer) return
    const remaining = Math.ceil(gate.budget.deadline - performance.now())
    audioTimer = setTimeout(
      () => {
        audioTimer = undefined
        boundAudio()
      },
      Math.max(1, remaining),
    ).unref()
  }
  function guide({ instructions, current, confirmed }: RealtimeGuidance) {
    boundAudio()
    if (discarded || closed) return
    if (
      typeof instructions !== 'string' ||
      instructions.length > 1200 ||
      !instructions.trim() ||
      typeof current !== 'function'
    )
      return discard()
    pending = {
      instructions: base + '\n' + instructions.trim(),
      current,
      confirmed,
      deadline: performance.now() + confirmationMs,
      timer: setTimeout(discard, confirmationMs).unref(),
    }
    wire.update(pending.instructions)
  }
  function delta(value: unknown) {
    if (partial === undefined || closed) return
    if (typeof value !== 'string' || value.length + partial.length > 250) {
      partial = undefined
      if (candidate) discard()
      return
    }
    partial += value
    const key = transcriptKey(partial)
    if (candidate) {
      if (key !== candidate.key) discard()
      return
    }
    if (!value || !key) return
    const guidance = gate.preview?.(partial)
    if (!guidance || closed) return
    // The final evaluator can reuse its object. Compare to the instructions
    // sent on the wire even if it updates that object in place.
    candidate = { key, guidance: { ...guidance } }
    if (committed) guide(candidate.guidance)
  }
  function final(text: string) {
    partial = undefined
    if (discarded) return wire.discard()
    if (candidate && transcriptKey(text) !== candidate.key) return discard()
    const decision = gate(text)
    if (decision) boundAudio()
    if (closed || discarded) return
    awaitingAudio = true
    if (candidate) {
      const { guidance } = candidate
      if (
        !decision ||
        typeof decision !== 'object' ||
        decision.instructions !== guidance.instructions ||
        (decision.current !== guidance.current && !current(guidance.current)) ||
        !current(decision.current)
      )
        return discard()
      // The final transcript and the provider acknowledgement can race.
      // Preserve the final authorization until the first deliverable audio.
      beforePlayback = decision.current
      candidate = undefined
      return
    }
    if (decision === true) return wire.create()
    if (decision === false) return discard()
    if (!decision || typeof decision !== 'object') throw Error('Invalid realtime decision')
    guide(decision)
  }
  function updated(instructions: unknown) {
    // A replay of the initial session.updated cannot release a candidate.
    if (!pending || pending.instructions !== instructions) return
    const { confirmed } = pending
    if (expired() || performance.now() >= pending.deadline || !current(pending.current)) return discard()
    clearConfirmation()
    if (closed) return
    try {
      confirmed?.()
    } catch {
      return discard()
    }
    if (!closed) wire.create()
  }
  return {
    delta,
    final,
    updated,
    commit() {
      committed = true
      // The upload can outlive a read permission or a short evidence TTL.
      // Validate before the instructions leave the workspace.
      if (!candidate) return
      const { guidance } = candidate
      if (!current(guidance.current)) return discard()
      if (!closed) guide(guidance)
    },
    // Refused guidance or an invalid speculative response can still be
    // handed to the workspace, but only after a valid final transcript.
    decline() {
      if (closed || (!awaitingAudio && !discarded && !candidate && !pending)) return false
      discard()
      return true
    },
    admit() {
      // Once exposed to the consumer, failure can no longer safely
      // trigger a replacement answer to the same input.
      clearTimeout(audioTimer)
      if (expired()) return false
      awaitingAudio = false
      const check = beforePlayback
      beforePlayback = undefined
      if (check && !current(check)) discard()
      return !closed && !discarded
    },
    close() {
      closed = true
      clearTimeout(audioTimer)
      clearConfirmation()
      candidate = partial = beforePlayback = undefined
    },
  }
}
