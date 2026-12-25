import { nativeVoice, voiceHistoryLimit, voicePlan } from '../sim.ts'
import type { SimDevice, VoiceCandidate, VoiceRouting, VoicePath, VoiceOutput } from '../sim.ts'
import type { Message, Session } from '../shared.ts'

export type HistoryFilter = (session: Session) => (message: Message) => string

// Project only committed dialogue. The DashScope socket uses a single turn.
// Never send system instructions, tool records or pending assistant fragments.
export function voiceHistory(session: Session, device: SimDevice, historyFilter?: HistoryFilter) {
  // Only direct, single-provider speech inherits the legacy history default.
  // Inspection and speculative routes require explicit device authorization.
  const limit = voiceHistoryLimit(device)
  if (!limit) return []
  const window = session.messages
    .slice(-8)
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.streaming && m.text.trim())
    .slice(-limit)
  // A completed answer can precede its input transcript. Do not send a
  // linked answer without the matching input in this authorized window.
  const inputs = new Set<string>()
  // Take at most one current knowledge snapshot per submitted window, only
  // if a committed assistant message actually passes the routing checks.
  let filter: ReturnType<HistoryFilter> | undefined
  return window.flatMap((m) => {
    const decision = m.caseInfo?.recognition?.decision
    const safety = m.caseInfo?.safety
    // Filter after slicing. Dropping one reply must never reach farther into
    // the conversation or disclose a new input outside the granted window.
    if (
      m.guided ||
      (m.caseInfo?.interrupted &&
        (!nativeVoice(m.caseInfo.voiceRouting) || m.caseInfo.voiceRouting?.provider !== device.provider)) ||
      decision === 'conflict' ||
      decision === 'low' ||
      safety?.injection ||
      safety?.memory === 'saved' ||
      safety?.memory === 'forgotten'
    )
      return []
    if (m.role === 'user') {
      // Keep admitted user speech within the same provider's authorized
      // window, but never pair it with an interrupted assistant draft.
      if (!m.caseInfo?.interrupted) inputs.add(m.turnId ?? m.id)
    } else if (m.role !== 'assistant' || (m.turnId && !inputs.has(m.turnId))) return []
    let text = m.text
    if (m.role === 'assistant' && historyFilter) {
      filter ??= historyFilter(session)
      text = filter(m)
      if (!text.trim()) return []
    }
    return [{ role: m.role, text: text.slice(0, 600) }]
  })
}

// Timings end at route selection. Neither the generated candidate nor its
// transcript is retained by this recorder. Late tasks cannot mutate a snapshot.
export function voiceRouting(device: SimDevice) {
  const plan = voicePlan(device)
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
        const result = { ...record, status, requested: since !== undefined }
        if (since !== undefined) result.durationMs ??= elapsed(since)
        return result
      },
    }
  }
  const cascade = candidate('cascade', 'workspace')
  const realtime = candidate('realtime', device.provider)
  return {
    plan,
    cascade,
    realtime,
    snapshot(output: VoiceOutput, input: VoicePath['input'], reason: string): VoiceRouting {
      const path: VoicePath =
        output === 'operator'
          ? { trigger: 'operator', input, playback: 'operator' }
          : output === 'native'
            ? input === 'asr'
              ? { trigger: 'greeting', input, playback: 'audio' }
              : { trigger: 'realtime', input, playback: 'audio' }
            : input === 'realtime'
              ? { trigger: 'transcript', input, playback: 'tts' }
              : { trigger: 'workspace', input, playback: 'tts' }
      const asr = cascade.snapshot(input === 'asr' && output === 'workspace')
      const remote = realtime.snapshot(output === 'native', reason === 'timeout')
      // The chosen text and the chosen audio do not have to come from the same adapter.
      if (input === 'asr' && output !== 'workspace') asr.status = 'transcribed'
      if (input === 'realtime' && output !== 'native') remote.status = 'transcribed'
      return {
        primary: plan.primary,
        output,
        ...path,
        durationMs: elapsed(start),
        historyMessages,
        candidates: [asr, remote],
      }
    },
  }
}
