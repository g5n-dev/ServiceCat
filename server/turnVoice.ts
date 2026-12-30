import type { Message, Session, TurnCaseInfo, VoiceWindow } from '../conversation.ts'
import type { Plan } from './intentPlan.ts'
import type { KnowledgePrompt } from './knowledgeQuery.ts'

import { voiceWindow, maxPhrases, drainMs } from './voiceWindow.ts'
export { firstVoicePhrase } from './voiceWindow.ts'

export type VoicePhrase = ((messageId: string, turnId: string, phrase: string) => boolean) & {
  progressive?: { windows: readonly number[]; idle(): boolean; onDrain(fn: () => void): () => void }
}

// Keep restricted or mixed replies behind the normal final commit. A model
// node with its own reply template is mixed even if the model wins.
export function plainVoiceTurn(session: Session, plans: Plan[], mode: 'standard' | 'pair' = 'standard') {
  const [plan] = plans
  // Phone and avatar calls created by the studio always carry simulation
  // settings, even in actual-call mode. Only the explicit pair may opt in.
  const studioCall =
    mode === 'pair' && ['phone', 'avatar', 'voice'].includes(session.channel) && !session.simulation?.sandbox
  return (
    plans.length === 1 &&
    session.status === 'active' &&
    !session.brief &&
    (!session.simulation || studioCall) &&
    !session.sandbox &&
    !plan.calls.length &&
    !plan.inputText &&
    plan.handoff === undefined &&
    plan.reply === undefined &&
    !plan.intent.topic &&
    plan.intent.risk === 'low' &&
    ['unknown', 'matched'].includes(plan.intent.status) &&
    !session.intents.some((intent) => intent.status === 'missing' && !intent.contextClosed)
  )
}

type Stats = NonNullable<TurnCaseInfo['voicePhrase']>
type Options = {
  answer: Message
  turnId: string
  eligible: () => boolean
  promptFilter?: () => KnowledgePrompt
  checkpoint: (characters: number, declined: boolean) => void
  accepted: (stats: Stats) => void
  deliver: VoicePhrase
  signal: AbortSignal
  elapsed: () => number
  failed: (error: unknown) => void
}

// Bound synchronous SQLite writes and TTS requests even when a model emits
// hundreds of short sentences. An unrelated save or interrupt can only see
// the stable prefix; the unverified tail stays local to this generation.
export function turnVoice(options: Options) {
  const { answer, turnId, signal, deliver, promptFilter } = options
  let open = true
  let received = ''
  let accepted: Stats | undefined
  let committed = ''

  const playback = deliver.progressive
  let waiting: number | undefined, timer: NodeJS.Timeout | undefined
  function clearPending() {
    clearTimeout(timer)
    timer = undefined
    waiting = undefined
  }
  const unsubscribe = playback?.onDrain(schedule)
  function dispose() {
    open = false
    clearPending()
    unsubscribe?.()
    signal.removeEventListener('abort', dispose)
  }
  signal.addEventListener('abort', dispose, { once: true })
  function schedule() {
    if (!playback || timer || waiting === undefined || !playback.idle() || signal.aborted || !open) return
    timer = setTimeout(
      () => {
        timer = undefined
        if (signal.aborted || !open || !playback.idle()) return
        try {
          processPending(true)
        } catch (error) {
          dispose()
          options.failed(error)
        }
      },
      Math.max(0, drainMs - (performance.now() - waiting)),
    )
  }
  function processPending(drain = false) {
    while (open) {
      const rest = received.slice(committed.length, committed.length + 97)
      const next = voiceWindow(rest, accepted?.count ?? 0, playback?.windows, drain)
      if (next.stop) {
        dispose()
        return
      }
      if (!next.batch) {
        if (next.pending) {
          waiting ??= performance.now()
          schedule()
        }
        return
      }
      clearPending()
      if (!offer(rest.slice(0, next.batch.characters), next.batch)) dispose()
      drain = false
    }
  }
  function offer(phrase: string, batch: VoiceWindow) {
    if (!options.eligible()) return false
    // A paused passage can cross a split. Checking isolated phrases alone
    // cannot authorize speech when the copy index has active restrictions.
    const next = committed + phrase
    const prompt = promptFilter?.()
    if (prompt && (!prompt.canStream || prompt.filterCopies(next) !== next)) return false
    answer.text = next
    options.checkpoint(next.length, false)
    signal.throwIfAborted()
    let queued = false
    try {
      queued = deliver(answer.id, turnId, phrase) === true
    } catch {
      // A synchronous sink rejection closes only the early-delivery path.
    }
    signal.throwIfAborted()
    if (!queued) {
      answer.text = committed
      options.checkpoint(committed.length, true)
      return false
    }
    committed = next
    accepted = {
      count: (accepted?.count ?? 0) + 1,
      characters: committed.length,
      durationMs: accepted?.durationMs ?? options.elapsed(),
      ...(playback && { windows: [...(accepted?.windows ?? []), batch] }),
    }
    options.accepted(accepted)
    return accepted.count < (playback?.windows.length ?? maxPhrases)
  }

  return {
    dispose,
    token(token: string, mode?: 'stream' | 'buffered') {
      if (!token || (!open && !accepted)) return
      received += token
      if (mode !== 'stream') {
        // A buffered terminal message can repeat all preceding deltas.
        if (accepted) throw Error('模型在语音转交后切换为整段回复')
        dispose()
        return
      }
      processPending()
    },
    verify(text: string) {
      dispose()
      if (accepted && !text.startsWith(received)) throw Error('模型终稿与已转交语音不一致')
      const prompt = promptFilter?.()
      if (prompt && prompt.filterCopies(text) !== text) throw Error('模型回复包含已暂停的知识')
    },
    // saveReply may have replaced every message from the SQLite checkpoint.
    // Resolve the ids again and retain only the part accepted by the sink.
    interrupt(session: Session) {
      if (!accepted) return
      const input = session.messages.findLast((m) => m.id === turnId)
      const saved = session.messages.findLast((m) => m.id === answer.id)
      if (!input || !saved) return
      input.caseInfo = { ...input.caseInfo, interrupted: true, voicePhrase: accepted }
      saved.text = committed
      saved.streaming = false
      return saved
    },
  }
}
