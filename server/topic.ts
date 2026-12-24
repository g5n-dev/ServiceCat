import { randomUUID } from 'node:crypto'
import { matchesTerm } from '../intentTerms.ts'
import type { Agent, Intent, IntentRule, Session, State } from '../shared.ts'
import { topicReply, topicVariants, type TopicConfig, type TopicDecision, type TopicNext } from '../topic.ts'
import { openRequests } from './intentOrder.ts'
import type { Plan } from './intentPlan.ts'

const change =
  /^(?:(?:好[的吧]?|嗯|请|我想|我们|现在|算了)[，,。\s]*)*(?:(?:换|切换)(?:一|另)?(?:个|下)?(?:新)?(?:主题|话题|问题|业务)|(?:切换|改聊)(?:到|成)?(?:其他|别的)(?:话题|业务)|说点别的|(?:switch|change)\s+(?:the\s+)?topic\b)[\s，,。.!！:：；;]*/i
export const switchesTopic = (text: string) => change.test(text.trim())

function tree(config: TopicConfig, rules: IntentRule[]) {
  const byId = new Map(rules.map((r) => [r.id, r]))
  const roots = new Set(config.roots)
  const resolve = (id?: string) => {
    let rule = id && byId.get(id)
    for (let depth = 0; rule && depth < 8; depth++) {
      if (!rule.enabled) return
      if (roots.has(rule.id)) return rule
      rule = rule.parentId && byId.get(rule.parentId)
    }
  }
  return { byId, roots, resolve }
}

// The scoped journal already excludes old roots, closed contexts and turns
// before an explicit topic change. Only the current pending request matters.
function nextQuestion(context?: Session): TopicNext {
  const pending = openRequests(context)[0]
  if (!pending) return 'general'
  if (pending.competing || (pending.disambiguation && pending.disambiguation.reason !== 'slots'))
    return 'choice'
  if (pending.missingSlot) return pending.missingSlot
  if (pending.disambiguation?.reason === 'slots') return pending.entities.orderId ? 'address' : 'orderId'
  return 'general'
}

export function checkTopic(config: TopicConfig | undefined, rules: IntentRule[]) {
  if (!config?.enabled) return
  const { byId, roots } = tree(config, rules)
  if (!roots.size) throw Error('请至少选择一个主题意图')
  if (roots.size !== config.roots.length) throw Error('主题意图不能重复')
  if (!config.redirect.trim() || !config.boundary.trim()) throw Error('请填写主题边界和引导话术')
  for (const id of roots) {
    const rule = byId.get(id)
    if (!rule?.enabled) throw Error('请先解除智能体与主题意图的绑定')
    let ancestor = rule.parentId
    for (let n = 0; ancestor && n < 8; n++) {
      if (roots.has(ancestor)) throw Error('主题意图不能同时选择父级和子级')
      ancestor = byId.get(ancestor)?.parentId
    }
  }
}

const transfer = (i: Intent) => i.type === 'human.transfer' && i.capabilityId === 'human.transfer'
export function topicTaskAllowed(state: State, agent: Agent, intent: Intent, capabilityId: string) {
  if (!agent.topic?.enabled) return true
  if (transfer(intent) && capabilityId === 'human.transfer') return true
  const root = tree(agent.topic, state.rules).resolve(intent.ruleId)
  return (
    !!root &&
    !intent.topicClosed &&
    root.id === intent.topic?.rootId &&
    (intent.topic.action === 'allow' || intent.topic.action === 'filter')
  )
}

// Scope an already ordered turn. Recognition has no side effects and never
// performs retrieval for unknown text when a topic is active.
export function scopedTurn(
  config: TopicConfig,
  state: State,
  text: string,
  session: Session | undefined,
  plan: (input: string, context?: Session, transferOnly?: boolean) => Plan[],
): Plan[] {
  const { resolve, byId } = tree(config, state.rules)
  const switching = switchesTopic(text)
  const input = switching ? text.trim().replace(change, '').trim() : text
  const latest = !switching ? session?.intents.findLast((i) => i.status !== 'provisional') : undefined
  const prior = latest && !latest.topicClosed ? latest.topic : undefined
  const active = prior?.rootId ? resolve(prior.rootId) : undefined
  const locked = active && active.id === prior?.rootId ? active : undefined
  const drift = prior?.rootId && !locked ? 0 : (prior?.drift ?? 0)
  let context: Session | undefined
  if (session && locked) {
    // Only this uninterrupted scope may answer clarifications or supply
    // entities. Pre-feature messages, stale roots and corrections form a cut.
    const cut = session.intents.findLastIndex(
      (i) =>
        i.status !== 'provisional' &&
        (i.contextClosed ||
          i.topic?.rootId !== locked.id ||
          (i.ruleId && resolve(i.ruleId)?.id !== locked.id)),
    )
    context = { ...session, intents: session.intents.slice(cut + 1) }
  }
  const initial = plan(input, context)
  const human = initial.find(
    ({ intent }) =>
      intent.type === 'human.transfer' && byId.get(intent.ruleId || '')?.capabilityId === 'human.transfer',
  )
  // A request for a person is independent of the active scope. It must not
  // accidentally dispatch the agent's wildcard workflow or another tool.
  if (human) {
    const direct = plan(input, undefined, true).find((p) => p.intent.type === 'human.transfer')
    if (direct) {
      const excluded = initial.filter((p) => p !== human).map((p) => p.intent.type)
      direct.intent.topic = {
        rootId: locked?.id,
        name: locked?.name,
        drift,
        action: excluded.length ? 'filter' : 'allow',
        excluded,
      }
      direct.inputText = '转接人工客服'
      return [direct]
    }
  }
  const root =
    locked ??
    initial
      .filter((p) => !p.intent.parentIntentId)
      .map((p) => resolve(p.intent.ruleId))
      .find(Boolean)
  const excluded = new Set<string>()
  function select(plans: Plan[], valid: (p: Plan) => boolean = () => true) {
    const selected = new Set<string>()
    return plans.filter((p) => {
      const i = p.intent
      if (
        root &&
        resolve(i.ruleId)?.id === root.id &&
        (!i.parentIntentId || selected.has(i.parentIntentId)) &&
        valid(p)
      ) {
        selected.add(i.id)
        return true
      }
      excluded.add(i.type)
      return false
    })
  }
  const allowed = select(initial)
  const boundary = (): Plan[] => {
    const count = switching && !input ? 0 : drift + 1
    const action = count >= config.redirectAfter ? 'redirect' : 'boundary'
    const topic: TopicDecision = {
      rootId: locked?.id,
      name: locked?.name,
      drift: count,
      action,
      excluded: [...excluded],
    }
    const name =
      locked?.name ||
      config.roots
        .map((id) => resolve(id)?.name)
        .filter(Boolean)
        .join('、') ||
      '当前业务'
    const variants = topicVariants(config, action)
    let template = variants[0]
    if (variants.length > 1) {
      // Rotation follows the committed branch, independent of the active scope
      // and drift. A single-template decision always used the first option.
      const previous = session?.intents.findLast(
        (i) => i.status !== 'provisional' && i.topic?.action === action,
      )?.topic
      const offset = previous ? (previous.variant?.index ?? 1) % variants.length : 0
      topic.variant = { index: offset + 1, total: variants.length }
      template = variants[offset]
    }
    if (template.includes('{next}')) topic.next = nextQuestion(context)
    const reply = topicReply(template, name, topic.next)
    const intent: Intent = {
      id: randomUUID(),
      type: 'unknown',
      status: 'blocked',
      confidence: 0,
      entities: {},
      risk: 'low',
      revision: 1,
      createdAt: Date.now(),
      rank: 1,
      reason: reply,
      topic,
    }
    return [{ intent, steps: [reply], reply, calls: [], waitMs: 0 }]
  }
  if (!root || !allowed.length) return boundary()
  let safe = input,
    plans = allowed
  const parts = input
    .split(/[,，。;；!?！？\n]|(?:另外|同时|顺便|以及|还有|并且|然后|再帮我)/)
    .map((s) => s.trim())
    .filter(Boolean)
  const types = new Set(allowed.map((p) => p.intent.type))
  if (parts.length > 16) {
    excluded.add('unknown')
    return boundary()
  }
  if (parts.length > 1 && parts.length <= 16) {
    const kept = parts.filter((part) => {
      const candidates = plan(part, context)
      const known = candidates.filter((p) => p.intent.type !== 'unknown')
      if (known.length) {
        const rejected = known.filter((p) => resolve(p.intent.ruleId)?.id !== root.id)
        for (const p of rejected) excluded.add(p.intent.type)
        return !rejected.length && known.some((p) => types.has(p.intent.type))
      }
      if (/^(?:你好|您好|谢谢|麻烦了|请问|麻烦你|好|好的|嗯|昨天的?|[a-z0-9_-]{3,37})$/i.test(part))
        return true
      excluded.add('unknown')
      return false
    })
    if (excluded.size) safe = kept.join('，')
  }
  if (excluded.size) {
    // If clauses cannot be separated, keep only explicit matched keywords
    // and a single known order number. Never forward rejected free text.
    const synthetic = !safe || safe === input
    if (synthetic) {
      const words = allowed.map(
        ({ intent }) =>
          byId
            .get(intent.ruleId || '')
            ?.keywords.filter((k) => matchesTerm(input.toLowerCase(), k.trim().toLowerCase()))
            .sort((a, b) => b.length - a.length)[0],
      )
      // An opening order is a read-only hint. Re-parsing it as a customer's
      // explicit number would allow a later write to inherit it.
      const ids = [
        ...new Set(
          allowed
            .filter((p) => !p.intent.briefOrder)
            .map((p) => p.intent.entities.orderId)
            .filter(Boolean),
        ),
      ]
      safe = [...words, ...(ids.length === 1 ? ids : [])].filter(Boolean).join('，')
    }
    if (!safe) return boundary()
    // Removing an out-of-scope alternative is not the customer's consent
    // to run the remaining one. Keep the original clarification even for
    // read-only tools; re-parsing the filtered words would erase the choice.
    const clarifying = allowed.every(
      (p) =>
        p.intent.status === 'missing' && p.intent.disambiguation && p.intent.competing && !p.calls.length,
    )
    if (clarifying) {
      safe = root.name
      for (const { intent } of allowed) {
        // Neither candidates nor slot values from the excluded branch
        // should be offered on the next turn.
        intent.disambiguation!.candidates = [...types].slice(0, 8)
        intent.entities = {}
        delete intent.orderIdConfirmed
      }
    } else
      plans = select(plan(safe, context), (p) => {
        const i = p.intent
        const before = allowed.find(({ intent }) => intent.type === i.type)
        if (!before || (before.intent.parentIntentId && !i.parentIntentId)) return false
        // Filtering must never turn an ambiguous or conditional change into
        // an unconditional write, attach a different order, or skip its parent.
        if (i.risk !== 'low' || p.calls.some((call) => call.approval)) {
          const original = before.intent
          if (i.status === 'matched' && (synthetic || original.status !== 'matched')) return false
          if (original.entities.shipping_status !== i.entities.shipping_status) return false
          if (i.entities.orderId && original.entities.orderId !== i.entities.orderId) return false
          if (i.entities.address && original.entities.address !== i.entities.address) return false
        }
        return true
      })
    if (!plans.length) return boundary()
  }
  for (const [i, p] of plans.entries()) {
    p.intent.topic = {
      rootId: root.id,
      name: root.name,
      drift: 0,
      action: excluded.size ? 'filter' : 'allow',
      excluded: [...excluded],
    }
    p.intent.rank = i + 1
    p.inputText ||= safe
    p.steps.unshift('当前主题 · ' + root.name)
  }
  return plans
}
