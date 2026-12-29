import type { Session, State } from '../shared.ts'
import { buildTurns } from '../turns.ts'
import { dialogueTimeline, type Step } from './dialogueTimeline.ts'

type Rows = Pick<State, 'events' | 'tasks'>
const same = <T>(a: T[], b: T[]) => a.length === b.length && a.every((item, n) => item === b[n])

// One selector per open dialog. workspaceDelta preserves unchanged objects.
// A task update in another session should not rebuild thousands of steps.
// Compare all retained records so event rotation and same-ID edits invalidate
// the result even if the last event in this conversation has not changed.
export function replaySequence() {
  let cached: (Rows & { session: Session; steps: Step[] }) | undefined
  return function sequence(state: Rows, session: Session) {
    const tasks = state.tasks.filter((t) => t.sessionId === session.id)
    const events = state.events.filter((e) => e.sessionId === session.id)
    if (cached?.session === session && same(cached.events, events) && same(cached.tasks, tasks))
      return cached.steps
    const turns = buildTurns({ sessions: [session], tasks, events })
    const steps = dialogueTimeline(turns, session.id)
    cached = { session, tasks, events, steps }
    return steps
  }
}
