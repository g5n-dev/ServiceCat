import { setImmediate } from 'node:timers/promises'

// A chain of resolved promises still starves the HTTP socket. Bound work
// between event-loop turns by elapsed time and by the number of small rows.
// Keep individual planning decisions synchronous and skip allocating a
// promise when there is no need to yield.
export function replayCheckpoint(signal: AbortSignal, validate?: () => void) {
  let units = 0
  const sliceMs = 1.5
  let until = performance.now() + sliceMs
  async function pause() {
    await setImmediate()
    signal.throwIfAborted()
    validate?.()
    units = 0
    until = performance.now() + sliceMs
  }
  return () => {
    signal.throwIfAborted()
    if (++units >= 8 || performance.now() >= until) return pause()
  }
}
