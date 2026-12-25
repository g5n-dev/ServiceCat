// The model proposes a read. Only the regular task executor can perform one.
// Model text is never authoritative after a business read.
import { maxReads, type TurnSafety } from '../agentPolicy.ts'
import type { Generate, Generation, ModelTool, ModelToolCall, ModelToolResult } from '../models.ts'
import type { Agent, Session, State, Task } from '../shared.ts'
import type { Plan } from './intentPlan.ts'
import { assistedRead, dialogueAct, effectivePolicy, orderNumbers } from './intent.ts'
import { detectInjection, redactPII } from './turnSafety.ts'
import { deliveryJob, toolAnswer, type KnowledgeContext } from './taskReply.ts'
import { readableRule } from './readFeedback.ts'
import { unconfirmedAnswer } from './knowledgeQuery.ts'

type Read = { name: string; type: string; description: string }
const registry: Read[] = [
  {
    name: 'get_order_details',
    type: 'order.query',
    description: '查询本次提问中明确给出的订单号对应的状态。',
  },
  {
    name: 'get_shipment',
    type: 'logistics.query',
    description: '查询本次提问中明确给出的订单号对应的配送进度。',
  },
  { name: 'search_knowledge', type: 'knowledge.query', description: '按客户本次原话查询已发布的业务知识。' },
]
function definition(read: Read, ids: string[]): ModelTool {
  const order = read.type !== 'knowledge.query'
  return {
    name: read.name,
    description: read.description,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: order ? ['order_id'] : [],
      properties: order ? { order_id: { type: 'string', enum: ids } } : {},
    },
  }
}
type Context = KnowledgeContext & {
  state: State
  session: Session
  agent: Agent
  text: string
  safety: TurnSafety
  current: (live: Agent) => boolean
  execute: (plan: Plan, signal: AbortSignal) => Promise<Task>
  bill: (output: Generation, ms: number) => void
}

export function eligibleForReads(agent: Agent, session: Session, plans: Plan[], text: string) {
  return (
    !!agent.assistance?.readLimit &&
    !agent.modelRoute &&
    !agent.flowId &&
    !agent.topic?.enabled &&
    !session.brief &&
    !session.simulation &&
    !session.sandbox &&
    !session.fork &&
    plans.length === 1 &&
    plans[0].intent.status === 'unknown' &&
    !plans[0].calls.length &&
    !plans[0].reply &&
    !session.intents.some((i) => i.status === 'missing' && !i.contextClosed) &&
    dialogueAct(text) === 'normal' &&
    !/(不要|别查|不需要|无需|不想|不用|不查|禁止|don't|do not|\bnever\b)/i.test(text)
  )
}

export function withAgentReads(generate: Generate, ctx: Context): Generate {
  const { state, session, text, agent, safety } = ctx
  // Only IDs from this final customer message, never history or model output.
  const ids = orderNumbers(redactPII(text)).slice(0, maxReads + 1)
  if (ids.length > maxReads) return generate
  const limit = Math.min(maxReads, agent.assistance?.readLimit ?? 0)
  const policy = effectivePolicy(state, agent.id)
  const budget = policy.timeoutMs
  const offered = registry.filter(
    (r) => (ids.length || r.type === 'knowledge.query') && readableRule(state, agent, r.type, policy),
  )
  if (!offered.length || !limit) return generate
  const tools = offered.map((r) => definition(r, ids))
  const samePolicy = () => {
    const live = state.agents.find((a) => a.id === agent.id)
    return (
      live?.enabled &&
      live.modelId === agent.modelId &&
      live.knowledge === agent.knowledge &&
      live.prompt === agent.prompt &&
      live.assistance?.strictFacts === agent.assistance?.strictFacts &&
      ctx.current(live) &&
      !live.modelRoute &&
      !live.flowId &&
      !live.topic?.enabled &&
      live.assistance?.readLimit === limit &&
      session.status === 'active' &&
      session.agentId === live.id &&
      live
    )
  }
  function authorize(call: ModelToolCall) {
    const read = offered.find((r) => r.name === call.name)
    const live = samePolicy()
    if (!live || !read) return
    const args = call.arguments
    const id = read.type === 'knowledge.query' ? undefined : args.order_id
    if (
      read.type === 'knowledge.query'
        ? Object.keys(args).length !== 0
        : Object.keys(args).length !== 1 || typeof id !== 'string' || !ids.includes(id)
    )
      return
    if (!readableRule(state, live, read.type, effectivePolicy(state, live.id))) return
    return { live, type: read.type, orderId: typeof id === 'string' ? id : undefined }
  }
  return async (request) => {
    const trace: NonNullable<TurnSafety['planner']> = { rounds: 0, reads: 0, limit, stop: 'running' }
    safety.planner = trace
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(budget)])
    const rounds: ModelToolResult[][] = []
    const used = new Set<string>()
    const callIds = new Set<string>()
    const jobs: { job: Task; call: ModelToolCall }[] = []
    const denied = () => {
      trace.stop = 'denied'
      throw Error('未能核实本次查询权限或参数，请重新提问。')
    }
    const answer = () => {
      const lines = jobs.map(({ call, job }) => {
        if (!authorize(call) || job.status !== 'completed') return denied()
        const message = toolAnswer(deliveryJob(job, ctx))
        return detectInjection(message) ? unconfirmedAnswer : redactPII(message)
      })
      if (trace.stop === 'limit' && ids.some((id) => !jobs.some(({ job }) => job.input.orderId === id)))
        lines.push('已达到单轮查询上限。其余订单请分批查询。')
      return [...new Set(lines)].join('\n')
    }
    try {
      for (;;) {
        signal.throwIfAborted()
        if (!samePolicy() || jobs.some(({ call, job }) => !authorize(call) || deliveryJob(job, ctx) !== job))
          return denied()
        const start = performance.now()
        trace.rounds++
        const output = await generate({
          ...request,
          startedAt: start,
          signal,
          tools,
          toolRounds: rounds,
          onToken: () => {},
          onGenerationEnd: undefined,
        })
        signal.throwIfAborted()
        if (!samePolicy()) {
          ctx.bill(output, performance.now() - start)
          return denied()
        }
        const calls = output.toolCalls ?? []
        if (!calls.length) {
          trace.stop = 'answered'
          return { ...output, text: jobs.length ? answer() : output.text }
        }
        // Preflight the entire batch before dispatch. A malformed sibling
        // cannot cause even a partial read. The same applies to repeated calls.
        const accepted: { call: ModelToolCall; plan: Plan }[] = []
        if (trace.reads + calls.length > limit) {
          trace.stop = 'limit'
          return { ...output, text: jobs.length ? answer() : '本次查询超过上限，请分批提供订单号。' }
        }
        for (const call of calls) {
          const approved = authorize(call)
          const plan = approved && assistedRead(state, approved.live, text, approved.type, approved.orderId)
          if (!plan || callIds.has(call.id)) {
            ctx.bill(output, performance.now() - start)
            return denied()
          }
          const key = JSON.stringify([call.name, plan.intent.entities.orderId])
          if (used.has(key)) {
            trace.stop = 'duplicate'
            return { ...output, text: jobs.length ? answer() : unconfirmedAnswer }
          }
          used.add(key)
          callIds.add(call.id)
          accepted.push({ call, plan })
        }
        const batch: ModelToolResult[] = []
        for (const { call, plan } of accepted) {
          signal.throwIfAborted()
          if (!authorize(call)) return denied()
          const job = await ctx.execute(plan, signal)
          signal.throwIfAborted()
          trace.reads++
          if (job.status !== 'completed') {
            trace.stop = 'failed'
            return { ...output, text: unconfirmedAnswer }
          }
          jobs.push({ call, job })
          const observation = toolAnswer(deliveryJob(job, ctx))
          if (detectInjection(observation)) return denied()
          batch.push({ ...call, content: redactPII(observation).slice(0, 1200) })
        }
        if (!ids.length && jobs.length) {
          trace.stop = 'answered'
          return { ...output, text: answer() }
        }
        if (trace.reads >= limit) {
          trace.stop = 'limit'
          return { ...output, text: answer() }
        }
        ctx.bill(output, performance.now() - start)
        rounds.push(batch)
      }
    } catch (error) {
      if (signal.aborted) trace.stop = request.signal.aborted ? 'cancelled' : 'failed'
      else if (trace.stop === 'running') trace.stop = 'failed'
      throw error
    }
  }
}
