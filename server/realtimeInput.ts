// Frames can arrive before session.updated. Keep raw views only for this
// handshake window. On a ready socket every new frame is submitted directly.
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
      if (ended) target.finish()
    },
    push(frame: Buffer) {
      if (closed) return
      if (ended || frame.length !== 640 || queued.length >= 1100) throw Error('Invalid capture input')
      if (sink) sink.push(frame)
      else queued.push(frame)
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
