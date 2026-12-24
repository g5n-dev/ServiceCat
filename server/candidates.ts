import { z } from 'zod'
import type { CandidatePlan } from '../sessionBrief.ts'
import type { State, Session } from '../shared.ts'
import { isReadTransport } from '../capabilityRules.ts'
import { briefSchema, checkBrief } from './brief.ts'
import { switchesTopic } from './topic.ts'
import { effectivePolicy, planTurn, dialogueAct, planWithdrawal } from './intent.ts'
import { turnModelPlan } from './intentPlan.ts'
import type { KnowledgeSearch } from './knowledgeQuery.ts'
import { directStep, localRead, allowsPrefetch } from './turnPrefetch.ts'

const compare = z.strictObject({ text: z.string().trim().min(1).max(12000), brief: briefSchema })

// Deliberately receives no runtime or transport. Eligibility is not a cache hit.
export function candidates(state: State, session: Session, input: unknown, search?: KnowledgeSearch) {
  const { text, brief } = compare.parse(input)
  checkBrief(state, brief)
  const agent = state.agents.find((a) => a.id === session.agentId && a.enabled)
  if (!agent) throw Error('智能体未启用')
  const chat =
    !!session.simulation?.sandbox?.model ||
    state.models.some((m) => m.kind === 'chat' && (agent.modelId ? m.id === agent.modelId : m.active))
  const act = dialogueAct(text, state.interruption)
  const switching = !!agent.topic?.enabled && switchesTopic(text)
  function project(s: Session): CandidatePlan[] {
    const withdrawal = planWithdrawal(state, s, text, act, switching, search)
    if (act === 'backchannel' || withdrawal?.confirmationOnly) {
      const type = act === 'normal' ? 'correct' : act
      return [{ type, status: type, confidence: 1, calls: [], prefetch: false, action: 'reply' }]
    }
    const policy = effectivePolicy(state, s.agentId, s.brief)
    const plans = withdrawal?.plans.length ? withdrawal.plans : planTurn(state, s.agentId, text, s, search)
    const model = turnModelPlan(plans, text, chat)
    return plans.map((plan) => {
      const { intent, calls } = plan
      const first = directStep(plan)
      const cap = first && state.capabilities.find((c) => c.id === first.id)
      const binding =
        cap && !s.simulation?.sandbox && isReadTransport(cap) && allowsPrefetch(state, policy, plan)
      const action =
        intent.status === 'blocked'
          ? 'blocked'
          : intent.status === 'missing'
            ? 'ask'
            : calls.length
              ? 'tool'
              : plan.handoff !== undefined
                ? 'handoff'
                : model?.node === plan
                  ? model.error
                    ? 'blocked'
                    : 'model'
                  : intent.status === 'unknown'
                    ? 'unknown'
                    : 'reply'
      return {
        type: intent.type,
        status: intent.status,
        reason: (model?.node === plan && model.error) || intent.reason,
        confidence: intent.confidence,
        calls,
        orderId: intent.entities.orderId,
        action,
        prefetch: !!(localRead(state, policy, plan) || binding),
      }
    })
  }
  const current = project(session),
    candidate = project({ ...session, brief })
  return { current, candidate, changed: JSON.stringify(current) !== JSON.stringify(candidate) }
}
