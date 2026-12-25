import type { SimDevice } from '../sim.ts'
import type { Session } from '../shared.ts'
import { voiceReceipts } from './voiceReceipt.ts'
import { realtimeInput } from './realtimeInput.ts'
import { realtimeTurn, type RealtimeGate } from './realtime.ts'
import { voiceHistory, type HistoryFilter } from './voiceRouting.ts'

// Only a pre-selected model may see live frames before the speech endpoint.
// A new onset cancels generation, but a completed response can still receive
// its own input transcript. Call teardown always cancels both.
export function simUplinks(
  device: SimDevice,
  session: Session,
  call: AbortSignal,
  historyFilter?: HistoryFilter,
) {
  const receipts = voiceReceipts(call)
  return function open(turn: AbortSignal, early: boolean, gate?: RealtimeGate, receipt = receipts()) {
    const input = realtimeInput()
    const own = new AbortController()
    function cancel() {
      own.abort()
    }
    if (turn.aborted) cancel()
    else turn.addEventListener('abort', cancel, { once: true })
    let voice: string | undefined
    let model = '',
      messages = 0
    const result = realtimeTurn(
      input,
      AbortSignal.any([own.signal, call]),
      device.provider,
      voiceHistory(session, device, historyFilter),
      true,
      (name, n, selected) => {
        voice = selected
        model = name
        messages = n
      },
      early ? 'early' : true,
      gate,
      receipt,
    )

    async function track() {
      try {
        const reply = await result
        if (!('stream' in reply)) return
        await reply.stream.result
      } catch {
        // Handshake failure before the endpoint. reply() still sees the error.
        input.close()
      } finally {
        turn.removeEventListener('abort', cancel)
      }
    }
    void track()
    return {
      receipt,
      push: input.push,
      finish: input.finish,
      cancel,
      async reply(submitted: (model: string, messages: number, voice?: string) => void) {
        const reply = await result
        submitted(model, messages, voice)
        return reply
      },
    }
  }
}
export type Uplink = ReturnType<ReturnType<typeof simUplinks>>
