import { setImmediate } from 'node:timers/promises'
import type { BadCase } from '../badcases.ts'
import { routeResult, type Evaluation } from '../routing.ts'
import type { State } from '../shared.ts'
import { prepareEvaluations } from './evaluationContext.ts'
import type { Replay } from './replayRequest.ts'

// All reads in a release decision, including the rollback candidate and
// extra labelled cases, share the same clock, knowledge and history guard.
// Never mutate the live suite during an event-loop yield.
export function formalPlanner(state: State, replay: Replay) {
  const prepare = prepareEvaluations(state, replay.knowledge.search, replay.readHistory)
  function check(item: Evaluation | BadCase) {
    const intents = prepare(item)
      .plan()
      .map((plan) => plan.intent)
    const reason = intents.find((i) => i.status === 'blocked')?.reason
    return {
      ...routeResult(intents, item.expected),
      ...(reason && { blockedReason: reason }),
    }
  }
  async function evaluate(suite = state.evaluations) {
    const results: Evaluation[] = []
    for (const sample of suite) {
      const result = check(sample)
      const { blockedReason: _, ...row } = sample
      results.push({ ...row, ...result, at: Date.now() })
      const pause = replay.checkpoint()
      if (pause) await pause
    }
    return results
  }
  async function firstFailure(examples: BadCase[], baseline?: typeof check): Promise<BadCase | undefined> {
    for (const item of examples) {
      if (!check(item).passed && (!baseline || baseline(item).passed)) return item
      const pause = replay.checkpoint()
      if (pause) await pause
    }
  }
  return { evaluate, check, firstFailure }
}

// The caller rechecks the issuing login and every input after encoding.
// A lost connection before commit must not leave a partial result set.
export async function formalResult(data: unknown, commit?: () => void, status = 200) {
  const body = Buffer.from(JSON.stringify(data))
  if (body.length >= 256 * 1024) await setImmediate()
  return { body, commit, status }
}
