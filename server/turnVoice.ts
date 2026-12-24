import type { Message, Session, TurnCaseInfo } from '../conversation.ts'
import type { Plan } from './intentPlan.ts'
import type { KnowledgePrompt } from './knowledgeQuery.ts'

export type VoicePhrase = (messageId: string, turnId: string, phrase: string) => boolean

// Keep restricted or mixed replies behind the normal final commit. A model
// node with its own reply template is mixed even if the model wins.
export function plainVoiceTurn(session: Session, plans: Plan[]) {
  const [plan] = plans
  return (
    plans.length === 1 &&
    session.status === 'active' &&
    !session.brief &&
    !session.simulation &&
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

// The prefix is never normalized. The SIM consumer removes exactly these
// code units from the committed answer. Exclude numbers, structured output,
// links and markup. A bare dot at a packet boundary may start a hostname.
export function firstVoicePhrase(text: string) {
  const head = text.slice(0, 48)
  if (/\b(?:https?|www|tool|function|arguments)\b|工具调用|调用函数/i.test(head)) return
  let letters = 0
  for (let i = 0; i < head.length; i++) {
    const char = head[i]
    if (/\p{L}/u.test(char)) letters++
    else if (char === ' ' || char === "'" || char === '’') continue
    else {
      if (char === '.') {
        if (!/\s/.test(text[i + 1] ?? '') || !head.slice(0, i).includes(' ')) return
      } else if (!'，,。！？!?；;'.includes(char)) return
      if (i >= 7 && letters >= 5) return text.slice(0, i + 1)
    }
  }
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
}

// Bound synchronous SQLite writes and TTS requests even when a model emits
// hundreds of short sentences. An unrelated save or interrupt can only see
// the stable prefix; the unverified tail stays local to this generation.
const maxPhrases = 5
export function turnVoice(options: Options) {
  const { answer, turnId, signal, deliver, promptFilter } = options
  let open = true
  let received = ''
  let accepted: Stats | undefined
  let committed = ''

  function offer(phrase: string) {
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
    }
    options.accepted(accepted)
    return accepted.count < maxPhrases
  }

  return {
    token(token: string, mode?: 'stream' | 'buffered') {
      if (!token || (!open && !accepted)) return
      received += token
      if (mode !== 'stream') {
        // A buffered terminal message can repeat all preceding deltas.
        if (accepted) throw Error('模型在语音转交后切换为整段回复')
        open = false
      }
      while (open) {
        const rest = received.slice(committed.length, committed.length + 49)
        const phrase = firstVoicePhrase(rest)
        if (!phrase) {
          if (rest.length > 48) open = false
          return
        }
        open = offer(phrase)
      }
    },
    verify(text: string) {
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
