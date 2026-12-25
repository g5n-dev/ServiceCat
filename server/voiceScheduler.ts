import { admit } from './voiceControl.ts'
import { Admission } from './voiceFrames.ts'

// A single FIFO until a stop. Detached work retains a resource slot only;
// it cannot release, fail or dispatch the replacement lane.
export function voiceScheduler<T extends { controller: AbortController }>(handlers: {
  run(item: T): Promise<void>
  interrupted(item: T, running: boolean): void
  release(item: T): void
  failed(item: T): void
}) {
  const queue: T[] = []
  let active: T | undefined
  let retiring = 0
  let closed = false
  function admission() {
    return closed ? Admission.Full : admit(queue.length + Number(!!active), retiring)
  }
  async function start(item: T) {
    active = item
    try {
      await handlers.run(item)
    } catch {
      if (active === item) handlers.failed(item)
    } finally {
      if (active !== item) retiring--
      else {
        active = undefined
        handlers.release(item)
        const next = queue.shift()
        if (next) void start(next)
      }
    }
  }
  function interrupt() {
    const old = active
    active = undefined
    const detached = queue.splice(0)
    if (old) {
      retiring++
      detached.unshift(old)
    }
    for (const item of detached) item.controller.abort()
    for (const item of detached) handlers.release(item)
    if (!closed) for (const item of detached) handlers.interrupted(item, item === old)
  }
  return {
    ready: () => admission() === Admission.Start,
    submit(item: T) {
      const decision = admission()
      if (decision === Admission.Full) return false
      if (decision === Admission.Start) void start(item)
      else queue.push(item)
      return true
    },
    interrupt,
    close() {
      closed = true
      interrupt()
    },
  }
}
