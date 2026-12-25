// One producer and one consumer per model response. The device credit window
// controls the consumer. Pause provider reads independently of the SIM socket.
type End =
  { status: 'completed'; bytes: number; text: string } | { status: 'failed' } | { status: 'cancelled' }
type Controls = { pause(): void; resume(): void; cancel(): void }
export const highWater = 64 * 1024
const lowWater = highWater / 4
// Five milliseconds of mono PCM16 at 24 kHz. Batch only tiny deltas that
// have already accumulated, within one SIM transport write.
const tiny = 240
const maxBatch = 2048
const released = Buffer.alloc(0)

export function realtimeStream(source: Controls) {
  let queue: Buffer[] = []
  let head = 0,
    queued = 0,
    peak = 0
  let paused = false,
    reading = false
  let wake: (() => void) | undefined
  let closed: End | undefined
  let resolve!: (result: End) => void
  const result = new Promise<End>((done) => {
    resolve = done
  })
  function signal() {
    wake?.()
    wake = undefined
  }
  function clear() {
    queue = []
    queued = head = 0
  }
  function take(sent: number) {
    const start = head
    let part = queue[head++]
    if (sent && part.length <= tiny) {
      // Keep the first packet untouched. Fill to the next 2 KiB boundary
      // so a short lead-in does not split every subsequent credit window.
      const limit = maxBatch - (sent % maxBatch)
      let bytes = part.length
      while (head < queue.length) {
        const n = queue[head].length
        if (n > tiny || bytes + n > limit) break
        bytes += n
        head++
      }
      if (head > start + 1) part = Buffer.concat(queue.slice(start, head), bytes)
    }
    queued -= part.length
    if (head === queue.length) clear()
    else if (head >= 32 && head * 2 >= queue.length) {
      // Copy at most one outstanding reference per retired fragment.
      queue = queue.slice(head)
      head = 0
    } else queue.fill(released, start, head)
    return part
  }
  function end(state: End) {
    if (closed) return
    closed = state
    if (state.status !== 'completed') clear()
    resolve(state)
    signal()
  }
  const invalid = () => !!closed && closed.status !== 'completed'
  function cancel() {
    clear()
    if (closed) return
    end({ status: 'cancelled' })
    source.cancel()
  }
  return {
    push(part: Buffer) {
      if (closed || !part.length) return
      // pause() affects future reads only. A WebSocket parser may already
      // have several messages in the current read, so also enforce a hard cap.
      if (queued + part.length > 2 * highWater) throw Error('Realtime audio backlog exceeded')
      queue.push(part)
      queued += part.length
      peak = Math.max(queued, peak)
      if (!paused && queued >= highWater) {
        paused = true
        source.pause()
      }
      signal()
    },
    end,
    reader: {
      result,
      cancel,
      peakBytes: () => peak,
      invalid,
      async pump(signal: AbortSignal, write: (part: Buffer) => Promise<void>) {
        if (reading) throw Error('Realtime response already consumed')
        reading = true
        let sent = 0
        if (signal.aborted) cancel()
        signal.addEventListener('abort', cancel, { once: true })
        try {
          for (;;) {
            signal.throwIfAborted()
            if (head === queue.length) {
              if (closed?.status === 'completed') return closed.bytes
              if (closed) throw Error('Realtime response stopped')
              await new Promise<void>((resolve) => {
                wake = resolve
              })
              continue
            }
            const part = take(sent)
            sent += part.length
            if (paused && !closed && queued <= lowWater) {
              paused = false
              source.resume()
              // A resumed producer may fail or cancel in this same call.
              signal.throwIfAborted()
              if (invalid()) throw Error('Realtime response stopped')
            }
            await write(part)
          }
        } finally {
          signal.removeEventListener('abort', cancel)
          cancel()
        }
      },
    },
  }
}
export type RealtimeReader = ReturnType<typeof realtimeStream>['reader']
