import type { SimDevice, VoiceCandidate, VoiceRouting } from '../sim.ts'
import type { Session } from '../shared.ts'

// Project only committed dialogue. The DashScope socket uses a single turn.
// Never send system instructions, tool records or pending assistant fragments.
export function voiceHistory(session: Session, device: SimDevice) {
  // Parallel candidates only answer greetings. Sending prior business context
  // to the speculative provider requires an explicit device-level opt-in.
  const limit =
    device.provider === 'openai' ? (device.historyLimit ?? (device.engine === 'realtime' ? 6 : 0)) : 0
  if (!limit) return []
  const window = session.messages
    .slice(-8)
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.streaming && m.text.trim())
    .slice(-limit)
  // A completed answer can precede its input transcript. Do not send a
  // linked answer without the matching input in this authorized window.
  const inputs = new Set<string>()
  return window.flatMap((m) => {
    const decision = m.caseInfo?.recognition?.decision
    if (decision === 'conflict' || decision === 'low') return []
    if (m.role === 'user') inputs.add(m.turnId ?? m.id)
    else if (m.role !== 'assistant' || (m.turnId && !inputs.has(m.turnId))) return []
    return [{ role: m.role, text: m.text.slice(0, 600) }]
  })
}

// Timings end at route selection. Neither the generated candidate nor its
// transcript is retained by this recorder. Late tasks cannot mutate a snapshot.
export function voiceRouting(device: SimDevice) {
  const start = performance.now()
  const elapsed = (since: number) => Math.round(performance.now() - since)
  let historyMessages = 0
  function candidate(engine: VoiceCandidate['engine'], provider: string) {
    let since: number | undefined
    const record: VoiceCandidate = { engine, provider, status: 'skipped' }
    return {
      begin() {
        since = performance.now()
        record.status = 'cancelled'
      },
      submitted(model: string, history = 0, voice?: string) {
        if (voice && voice.length <= 128) record.voice = voice
        record.model = model
        if (engine === 'realtime') historyMessages = history
      },
      finish(ok: boolean) {
        record.status = ok ? 'discarded' : 'failed'
        if (since !== undefined) record.durationMs = elapsed(since)
      },
      snapshot(selected: boolean, timeout = false): VoiceCandidate {
        const status = selected ? 'selected' : timeout ? 'timeout' : record.status
        const result = { ...record, status }
        if (since !== undefined) result.durationMs ??= elapsed(since)
        return result
      },
    }
  }
  const cascade = candidate('cascade', 'workspace')
  const realtime = candidate('realtime', device.provider)
  return {
    cascade,
    realtime,
    snapshot(engine: VoiceCandidate['engine'], reason: string): VoiceRouting {
      return {
        durationMs: elapsed(start),
        historyMessages,
        candidates: [
          cascade.snapshot(engine === 'cascade'),
          realtime.snapshot(engine === 'realtime', reason === 'timeout'),
        ],
      }
    },
  }
}
