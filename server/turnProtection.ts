import type { Agent, State } from '../shared.ts'
import type { TurnSafety } from '../agentPolicy.ts'
import { createReplyGuard } from './turnSafety.ts'
import { resolveAnswer, unconfirmedAnswer } from './knowledgeQuery.ts'
import type { KnowledgeContext } from './taskReply.ts'

// Use the current publication at delivery, not the article from prompt creation.
// Never consult the index for greetings, deltas or authoritative task receipts.
export function protectGeneration(
  ctx: KnowledgeContext & { state: State },
  agent: Agent,
  query: string,
  trace: TurnSafety,
) {
  const strict = !!agent.assistance?.strictFacts
  let mustWithhold = false
  const guard = createReplyGuard({
    mode: strict ? 'strict' : 'guarded',
    evidence: () => {
      const live = ctx.state.agents.find((a) => a.id === agent.id)
      if (!live?.enabled) {
        mustWithhold = true
        return []
      }
      const filter = ctx.promptFilter?.()
      const note = filter ? filter.filterCopies(live.knowledge) : live.knowledge
      const { hit, needsReview } = resolveAnswer(ctx.search, query)
      if (needsReview) {
        mustWithhold = true
        return []
      }
      if (hit) mustWithhold = true
      return hit ? [hit.passage] : [note]
    },
  })
  return {
    token: guard.push,
    finish(text: string, spoken: string) {
      const verdict = trace.planner?.reads ? 'ok' : guard.verify(text)
      trace.facts = verdict
      const withheld = verdict !== 'ok' && (verdict !== 'unsupported' || strict || mustWithhold)
      return { withheld, text: withheld ? spoken + unconfirmedAnswer : text }
    },
  }
}
