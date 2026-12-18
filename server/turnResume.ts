import { speechKey } from '../speech.ts'
import type { Intent, Session } from '../shared.ts'
import type { Plan } from './intentPlan.ts'

// A partial transcript can interrupt before the final arrives. Anchor to the
// durable input rather than the current controller or the last open job.
export function pausedInput(session: Session, text: string) {
  let paused = false
  for (let n = session.messages.length - 1; n >= 0; n--) {
    const input = session.messages[n]
    if (input.role !== 'user' || input.caseInfo?.backchannel) continue
    if (input.caseInfo?.playbackPause) {
      paused = true
      continue
    }
    // A completed response can be interrupted during playback. Its status
    // stays completed, but a request to continue still refers to its jobs.
    const resume = /^(?:请)?(?:继续|接着|再说一遍|continue|resume)/i.test(text)
    return (
      input.caseInfo?.continuedFrom ??
      (paused || input.caseInfo?.interrupted || resume ? input.id : undefined)
    )
  }
}

// Only explicit requests to continue an unchanged operation can reuse its
// result. New parameters and additional intents go through normal planning.
export function resumeIntents(text: string, plans: Plan[], prior: Intent[]) {
  const key = speechKey(text)
  if (/^(?:请)?(?:继续|接着说|继续说|再说一遍|接着讲|继续讲|继续刚才的|continue|resume)$/.test(key))
    return prior
  if (!/^(?:请)?(?:继续|接着)/.test(key) || plans.length !== 1) return []
  const { intent } = plans[0]
  if (intent.status === 'blocked') return []
  const matching = prior.filter(
    (i) =>
      i.type === intent.type &&
      i.ruleId === intent.ruleId &&
      Object.entries(intent.entities).every(([key, value]) => i.entities[key] === value),
  )
  return matching.length === 1 ? matching : []
}
