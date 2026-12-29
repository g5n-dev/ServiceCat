import { createContext, useContext, useMemo, useState } from 'react'
import type { Session, Intent } from '../shared'
import type { Turn } from '../turns'
import { spokenOrders } from './dialogueEntities'
import { currentDraft } from './navigation'

// One live choice shared by the narrow transcript, voice tabs and inspector.
// A historical inspector owns its selection and cannot retarget a live turn.
export const IntentChoice = createContext<{ id: string; choose: (id: string) => void } | undefined>(undefined)
export function useIntentGroup(session: Session, last?: Intent, focus?: Turn | null) {
  const live = useContext(IntentChoice)
  const [stored, set] = useState(() => (focus && currentDraft<string>('inspector.inquiry')) || '')
  const { id, choose } = focus === undefined && live ? live : { id: stored, choose: set }
  const plans = useMemo(
    () =>
      focus?.intents ??
      (last?.messageId ? session.intents.filter((i) => i.messageId === last.messageId) : []),
    [focus?.intents, session.intents, last?.messageId],
  )
  const group = useMemo(
    () =>
      plans.length > 1
        ? spokenOrders(
            plans,
            focus?.input.text ?? session.messages.findLast((m) => m.id === last?.messageId)?.text,
          )
        : plans,
    [plans, session.messages, last?.messageId, focus?.input.text],
  )
  const explicit = group.find((i) => i.id === id)
  return {
    group,
    explicit,
    choose,
    current: explicit || group[0] || last,
    reordered: group.some((i, n) => i !== plans[n]),
  }
}
