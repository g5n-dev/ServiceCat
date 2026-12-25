import type { Agent, Intent, Message, Session, State, Task } from '../shared.ts'
import { cardForTask } from '../cards.ts'
import { checkDirectAnswer } from './intent.ts'
import { turnModelPlan, type Plan } from './intentPlan.ts'
import { topicTaskAllowed } from './topic.ts'
import { unconfirmedAnswer } from './knowledgeQuery.ts'
import { deliveryJob, knowledgeSource, toolAnswer, type KnowledgeContext } from './taskReply.ts'
import { interpolate } from './tools.ts'
import { responseText } from './phrases.ts'
import { handoffIssue } from './voicePolicy.ts'
import type { Scene } from '../quality.ts'

type Group = { plan: Plan; jobs: readonly Task[] }

// Refresh eligibility only once, after any simulated delay. The publication
// check may read the knowledge index. Never rewrite a stored tool result.
export function refreshReplies(
  groups: Group[],
  session: Session,
  text: string,
  delayed: boolean,
  ctx: KnowledgeContext & { state: State },
): Group[] {
  return groups.map((group) => {
    const { plan, jobs } = group
    const { intent } = plan
    if (!jobs.length && delayed && intent.status === 'matched') {
      const live = ctx.state.agents.find((a) => a.id === session.agentId)
      if (!live?.enabled || !topicTaskAllowed(ctx.state, live, intent, '')) {
        intent.status = 'blocked'
        intent.reason = '主题配置已变更，请重新发起请求。'
      }
      checkDirectAnswer(plan, text, ctx.search)
    }
    // A flow can hand off without ever running human.transfer, or only
    // after a wait. Recheck at delivery, before using its success wording.
    if (
      plan.handoff !== undefined &&
      (intent.status === 'matched' || intent.status === 'completed') &&
      jobs.every((j) => j.status === 'completed')
    ) {
      const issue = handoffIssue(ctx.state, session)
      if (issue) {
        intent.status = 'failed'
        intent.reason = issue
        // Previous tools keep their own receipts in the execution journal.
        // The reply now belongs to the failed handoff, not a preceding tool.
        return { plan, jobs: [] }
      }
    }
    if (
      (intent.status === 'failed' && intent.reason) ||
      intent.topic?.action === 'boundary' ||
      intent.topic?.action === 'redirect' ||
      intent.status === 'blocked' ||
      intent.status === 'missing' ||
      plan.handoff !== undefined
    )
      return group
    if (jobs.length && jobs.every((j) => j.status === 'completed')) {
      const last = jobs.at(-1)!
      const current = deliveryJob(last, ctx)
      return current === last ? group : { plan, jobs: [...jobs.slice(0, -1), current] }
    }
    if (
      !jobs.length &&
      plan.reply &&
      (intent.type === 'knowledge.query' || intent.type === 'unknown') &&
      ctx.promptFilter &&
      ctx.promptFilter().filterCopies(plan.reply) !== plan.reply
    )
      return { jobs, plan: { ...plan, reply: unconfirmedAnswer, model: undefined } }
    return group
  })
}

// This decision is repeatable on a frozen input. Handoffs, intent completion,
// model I/O and persistence belong to the caller.
export function decideReply(
  groups: Group[],
  state: Pick<State, 'cards' | 'capabilities'>,
  agent: Agent,
  session: Pick<Session, 'name' | 'status'>,
  text: string,
  hasChat: boolean,
) {
  const phrase = (scene: Scene, reason?: string, service?: string) =>
    responseText(agent, session, scene, reason, service)
  const handoffs: string[] = []
  const completed: Intent[] = []
  const human = session.status === 'human'
  const responses: string[] = []
  let card: Message['card'], source: Message['source']
  let controlled = false
  for (const { plan, jobs } of groups) {
    const { intent } = plan
    if (!jobs.length && intent.status === 'failed' && intent.reason) {
      controlled = true
      responses.push(intent.reason)
      continue
    }
    if (intent.topic?.action === 'boundary' || intent.topic?.action === 'redirect') {
      controlled = true
      responses.push(plan.reply!)
      continue
    }
    if (intent.status === 'blocked' || intent.status === 'missing') {
      controlled = true
      const clarification = intent.disambiguation && agent.clarification?.[intent.disambiguation.reason]
      responses.push(
        intent.status === 'missing'
          ? (clarification ?? phrase('missing', intent.reason!))
          : phrase('blocked'),
      )
      continue
    }
    const pending = jobs.find((j) => j.status !== 'completed')
    if (pending) {
      controlled = true
      const name = state.capabilities.find((c) => c.id === pending.capabilityId)?.name
      responses.push(
        pending.receipt
          ? toolAnswer(pending)
          : pending.status === 'failed' && agent.phrases
            ? [toolAnswer(pending), phrase('failure')].join(' ')
            : pending.status === 'waiting_approval'
              ? phrase('approval', toolAnswer(pending), name || pending.capabilityId)
              : (name ? name + ' · ' : '') + toolAnswer(pending),
      )
      continue
    }
    if (
      plan.handoff !== undefined ||
      jobs.some((j) => j.capabilityId === 'human.transfer' && (human || handoffs.length > 0))
    ) {
      handoffs.push(intent.id)
      controlled = true
      responses.push(plan.handoff || phrase('handoff'))
    } else if (jobs.length) {
      // Verified business outcomes are authoritative even when an LLM is
      // available. Never stream a model's guess about an executed action.
      const job = jobs.at(-1)!
      responses.push(toolAnswer(job))
      card = cardForTask(state, job) ?? card
      source = knowledgeSource(job) ?? source
      controlled = true
    } else if (plan.reply) {
      controlled = plan.model === undefined || controlled
      try {
        responses.push(
          interpolate(plan.reply, {
            ...intent.entities,
            text: plan.inputText || text,
            intent: intent.type,
            result: '',
          }),
        )
      } catch {
        responses.push('回复模板参数不完整，请转接人工客服。')
      }
    }
    if (!jobs.length && intent.status === 'matched' && plan.model === undefined) completed.push(intent)
  }
  const local =
    [...new Set(responses)].join('\n') ||
    phrase(/^(?:你好|您好|嗨|hi|hello|在吗)/i.test(text) ? 'greeting' : 'fallback')
  const plans = groups.map(({ plan }) => plan)
  const decision = turnModelPlan(plans, text, hasChat, controlled)
  const modelNodes = decision?.input ? [decision.node] : plans.filter((p) => p.model !== undefined)
  const compose = (reply: string) => (controlled ? [...new Set([...responses, reply])].join('\n') : reply)
  return { responses, card, source, controlled, local, decision, modelNodes, compose, handoffs, completed }
}
