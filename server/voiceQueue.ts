// Each local Whisper service has four admission slots and up to two decoders. Limit
// speculative work so final turns can enter even during overlapping speech.
// Reserve a slot for non-streaming clients and already-aborted native work.
export function voiceQueue() {
  type Pool = { active: number; waiting: Set<() => void> }
  const pools = new Map<string, Pool>()

  return async function schedule(
    destination: string,
    partial: boolean,
    signal: AbortSignal,
    run: () => Promise<void>,
  ) {
    signal.throwIfAborted()
    if (!destination) return run()
    const pool = pools.get(destination) ?? { active: 0, waiting: new Set<() => void>() }
    if (partial && (pool.active >= 2 || pool.waiting.size)) return
    pools.set(destination, pool)
    if (pool.active >= 3) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        const cancel = () => {
          pool.waiting.delete(wake)
          reject(signal.reason)
        }
        signal.addEventListener('abort', cancel, { once: true })
        pool.waiting.add(wake)
      })
    } else pool.active++
    try {
      signal.throwIfAborted()
      await run()
    } finally {
      // Transfer the permit directly. At most one final per socket enters
      // this FIFO, so a talkative session cannot block the other microphones.
      const next = pool.waiting.values().next().value
      if (next) {
        pool.waiting.delete(next)
        next()
      } else {
        pool.active--
        if (!pool.active) pools.delete(destination)
      }
    }
  }
}
