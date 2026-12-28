// Reuse the bounded handshake queue when a long capture meets a slow socket.
// On a writable connection frames still pass directly to the encoder.
type Sink = { push: (frame: Buffer) => void; finish: () => void }
export function realtimeInput(maxFrames = 1100) {
  const queued: Buffer[] = []
  let sink: Sink | undefined
  let resume: (() => void) | undefined
  let ended = false,
    submitted = false,
    closed = false
  function flush() {
    const target = sink
    if (!target || submitted) return
    let sent = 0
    while (sent < queued.length && !resume && !closed) target.push(queued[sent++])
    if (sent) queued.splice(0, sent)
    if (ended && !resume && !closed) {
      submitted = true
      target.finish()
    }
  }
  return {
    attach(target: Sink) {
      if (closed || sink) throw Error('Input already attached')
      sink = target
      flush()
    },
    pause() {
      const wake = () => {
        if (resume !== wake) return
        resume = undefined
        flush()
      }
      resume = wake
      return wake
    },
    push(frame: Buffer) {
      if (closed) return
      if (ended || frame.length !== 640 || queued.length >= maxFrames) throw Error('Invalid capture input')
      if (sink && !resume) sink.push(frame)
      else if (frame.buffer.byteLength <= 2 * frame.length) queued.push(frame)
      else {
        // During handshake a tiny view can pin an entire network slab.
        // Store these frames outside the Buffer pool to bound retained bytes.
        const copy = Buffer.allocUnsafeSlow(frame.length)
        copy.set(frame)
        queued.push(copy)
      }
    },
    finish() {
      if (closed || ended) return
      ended = true
      flush()
    },
    close() {
      closed = true
      queued.length = 0
      resume = undefined
      sink = undefined
    },
  }
}
export type RealtimeInput = ReturnType<typeof realtimeInput>
