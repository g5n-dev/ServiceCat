// Shared by the call's final recognizers. Grace admits only an input
// transcript. It grants no rights to run a tool, speak or advance a turn.
export function voiceReceipts(connection: AbortSignal) {
  let generation = new AbortController()
  let scope = AbortSignal.any([connection, generation.signal])
  function revoke() {
    generation.abort()
    generation = new AbortController()
    scope = AbortSignal.any([connection, generation.signal])
  }
  const waiting = new Set<() => void>()
  function receipt() {
    const call = scope
    let resolve!: (text: string) => void
    const result = new Promise<string>((done) => {
      resolve = done
    })
    let text: string | undefined
    function finish(value: string) {
      if (text !== undefined) return
      text = value
      resolve(value)
    }
    function grace(stop: () => void) {
      if (call.aborted) {
        stop()
        return () => {}
      }
      const deadline = setTimeout(expire, 2000).unref()
      function release() {
        clearTimeout(deadline)
        call.removeEventListener('abort', expire)
        waiting.delete(expire)
      }
      function expire() {
        release()
        stop()
      }
      call.addEventListener('abort', expire, { once: true })
      waiting.add(expire)
      if (waiting.size > 2) waiting.values().next().value?.()
      return release
    }
    return { call, result, current: () => text, finish, grace }
  }
  return Object.assign(receipt, { revoke })
}
export type VoiceReceipt = ReturnType<ReturnType<typeof voiceReceipts>>
