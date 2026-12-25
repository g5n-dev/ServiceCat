import { speechKey } from '../speech.ts'
import { realtimeInput } from './realtimeInput.ts'
import { realtimeTurn, type RealtimeProvider } from './realtime.ts'

export type VoiceObserverSummary = {
  status: 'agreed' | 'disagreed' | 'unavailable' | 'timeout' | 'cancelled'
  durationMs: number
  provider: RealtimeProvider
}

// An explicitly enabled, input-only cross-check. Its socket, cancellation
// and deadlines are private. No history, generation or dispatch capability.
export function voiceObserver(
  provider: RealtimeProvider,
  signal: AbortSignal,
  report: (summary: VoiceObserverSummary) => void,
) {
  const start = performance.now()
  const input = realtimeInput()
  const request = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let observed = '',
    primary = ''
  function settle(status: VoiceObserverSummary['status']) {
    if (request.signal.aborted) return
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    primary = observed = ''
    input.close()
    request.abort()
    const summary = { status, durationMs: Math.round(performance.now() - start), provider }
    // An observation sink cannot fail capture, even during synchronous abort.
    void Promise.resolve()
      .then(() => report(summary))
      .catch(() => {})
  }
  function cancel() {
    settle('cancelled')
  }
  function decide() {
    if (observed && primary) settle(observed === primary ? 'agreed' : 'disagreed')
  }
  if (signal.aborted) cancel()
  else {
    signal.addEventListener('abort', cancel, { once: true })
    // Returning false from the transcript gate closes the transport with
    // a redirect. In particular, response.create is never sent.
    void realtimeTurn(input, request.signal, provider, [], false, undefined, false, () => false)
      .then((reply) => {
        if (request.signal.aborted) return
        if (!('redirect' in reply)) return settle('unavailable')
        observed = speechKey(reply.transcript)
        if (!observed) return settle('unavailable')
        decide()
      })
      .catch(() => settle('unavailable'))
  }
  return {
    push(frame: Buffer) {
      if (timer || request.signal.aborted) return
      try {
        input.push(frame)
      } catch {
        settle('unavailable')
      }
    },
    finish() {
      if (timer || request.signal.aborted) return
      timer = setTimeout(() => settle('timeout'), 2000).unref()
      try {
        input.finish()
      } catch {
        settle('unavailable')
      }
    },
    compare(text: string) {
      if (primary || request.signal.aborted) return
      // A direct model can deliver audio before its own final transcript.
      primary = speechKey(text)
      decide()
    },
    cancel,
  }
}
