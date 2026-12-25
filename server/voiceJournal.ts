import type { Message, Session } from '../shared.ts'
import type { openStore } from './store.ts'
import type { VoiceReceipt } from './voiceReceipt.ts'

type Store = Pick<ReturnType<typeof openStore>, 'commitSession' | 'emit'>

// This lane cannot generate replies. A correction, takeover, replacement or
// call teardown revokes even its single right to fill a blank transcript.
export function voiceJournal(
  session: Session,
  store: Store,
  failure: (stage: 'dispatch', id: string) => void,
) {
  function fill(input: Message, index: number, text: string, realtime: boolean) {
    if (session.status !== 'active' || session.messages[index] !== input || input.text) return
    const turnId = input.id
    store.commitSession(
      session,
      () => {
        if (text) input.text = text
        // The workspace recognizer already emitted its own timed ASR event.
        store.emit(text ? (realtime ? 'asr.completed' : 'asr.restored') : 'asr.failed', session.id, {
          turnId,
          speechId: turnId,
          realtime,
        })
      },
      turnId,
      undefined,
      [input],
    )
  }

  // An onset may win before the engine has delivered anything to the
  // dialogue runtime. Reserve the old input's place before opening the next.
  function interrupted(turnId: string, receipt: VoiceReceipt, realtime: boolean) {
    if (
      session.status !== 'active' ||
      receipt.call.aborted ||
      session.messages.some((message) => message.id === turnId)
    )
      return
    const createdAt = Date.now()
    const input: Message = {
      id: turnId,
      clientMessageId: turnId,
      turnId,
      createdAt,
      role: 'user',
      text: receipt.current() ?? '',
      caseInfo: { interrupted: true, orchestration: { reason: 'media', at: createdAt } },
    }
    const index = session.messages.length
    store.commitSession(
      session,
      () => {
        session.messages.push(input)
        session.updatedAt = createdAt
        store.emit('message.received', session.id, { messageId: turnId, turnId })
        store.emit('runtime.interrupted', session.id, { turnId, reason: 'media', generation: false })
      },
      turnId,
    )
    if (!input.text)
      void receipt.result
        .then((text) => {
          if (!receipt.call.aborted) fill(input, index, text, realtime)
        })
        .catch(() => failure('dispatch', turnId))
  }
  return { fill, interrupted }
}
