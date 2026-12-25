// Frames can arrive before session.updated. On a ready socket every
// frame passes directly to the encoder, without a copy or handshake queue.
type Sink = { push: (frame: Buffer) => void; finish: () => void }
export function realtimeInput() {
  const queued: Buffer[] = []
  let sink: Sink | undefined
  let ended = false,
    closed = false
  return {
    attach(target: Sink) {
      if (closed || sink) throw Error('Input already attached')
      sink = target
      for (const frame of queued) target.push(frame)
      queued.length = 0
      if (ended && !closed) target.finish()
    },
    push(frame: Buffer) {
      if (closed) return
      if (ended || frame.length !== 640 || queued.length >= 1100) throw Error('Invalid capture input')
      if (sink) sink.push(frame)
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
      sink?.finish()
    },
    close() {
      closed = true
      queued.length = 0
      sink = undefined
    },
  }
}
export type RealtimeInput = ReturnType<typeof realtimeInput>
