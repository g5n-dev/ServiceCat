import type { IntentChange } from '../conversation.ts'
import type { Intent, Session, State } from '../shared.ts'
import type { Plan } from './intentPlan.ts'
import { keywordScore } from '../intentTerms.ts'

export function retireContext(intent: Intent, journal?: IntentChange) {
  if (intent.contextClosed) return
  intent.contextClosed = true
  if (journal) (journal.retired ??= []).push(intent.id)
}

// Withdrawn ASR hypotheses remain in the journal as cancelled without a
// message. Keep cancelled requests from real turns and older accepted intents
// that predate message IDs.
export function committedIntent(intent: Intent) {
  return intent.status !== 'provisional' && !(intent.status === 'cancelled' && !intent.messageId)
}

// The session journal is authoritative after a restart. Keep every unanswered
// request, newest turn first and highest-ranked item first within each turn.
export function openRequests(session?: Session) {
  const rows: Intent[] = []
  if (!session) return rows
  for (let n = session.intents.length - 1; n >= 0; n--) {
    const i = session.intents[n]
    // A correction can close just one interrupted turn. A global stop
    // explicitly marks every prior intent, including older missing slots.
    if (i.contextClosed) continue
    if (i.status === 'missing') rows.push(i)
  }
  if (rows.length < 2) return rows
  return rows.sort((a, b) => (a.messageId === b.messageId ? (a.rank ?? 0) - (b.rank ?? 0) : 0))
}

// Resolving a competing change closes the other alternatives from that
// same turn. Replay must close exactly the requests the live turn closed.
export function superseded(session: Session, previous: Intent, next: Intent) {
  if (previous.status !== 'missing') return []
  if (!previous.competing || next.competing) return [previous]
  const siblings = session.intents.filter(
    (i) =>
      i.id !== previous.id && i.competing && i.status === 'missing' && i.messageId === previous.messageId,
  )
  return [...siblings, previous]
}

function linkPrior(i: Intent, open: Intent[]) {
  if (!open.length) return
  const prior = open.find(
    (p) =>
      p.type === i.type &&
      p.inquiryFor === i.inquiryFor &&
      (!p.ruleId || p.ruleId === i.ruleId) &&
      (!p.entities.orderId || !i.entities.orderId || p.entities.orderId === i.entities.orderId),
  )
  if (prior) i.resumesId = prior.id
}

// A dependency exists only between two explicit matches in this turn. A
// priority setting must never manufacture a second (possibly write) action.
export function arrange(state: State, plans: Plan[], open: Intent[], text: string) {
  // A single plan has no siblings to sort. Keep the same resume,
  // interruption and invalid self-dependency checks without building a DAG.
  if (plans.length === 1) {
    const i = plans[0].intent
    const rule = i.ruleId && state.rules.findLast((r) => r.id === i.ruleId)
    if (rule && rule.parentId && rule.parentId === i.ruleId) throw new Error('意图不能循环嵌套')
    i.priority = (rule && rule.priority) || 0
    i.rank = 1
    linkPrior(i, open)
    if (open.length && i.type !== 'unknown' && !i.resumesId) i.interruptedId = open[0].id
    return plans
  }
  const rules = new Map(state.rules.map((r) => [r.id, r]))
  const children = new Map<Plan, Plan[]>()
  const roots: Plan[] = []
  const score = new Map<Plan, number>()
  const lower = text.toLowerCase()
  for (const plan of plans) {
    const i = plan.intent
    const rule = (i.ruleId && rules.get(i.ruleId)) || undefined
    i.priority = rule?.priority ?? 0
    score.set(plan, rule ? keywordScore(lower, rule.keywords) : 0)
    const parent =
      rule?.parentId &&
      plans.find(
        (p) =>
          p.intent.ruleId === rule.parentId &&
          (!i.entities.orderId ||
            !p.intent.entities.orderId ||
            i.entities.orderId === p.intent.entities.orderId),
      )
    if (parent) {
      i.parentIntentId = parent.intent.id
      const list = children.get(parent) || []
      list.push(plan)
      children.set(parent, list)
    } else roots.push(plan)
    linkPrior(i, open)
  }
  const ordered: Plan[] = []
  function visit(group: Plan[], parent?: Plan) {
    group.sort((a, b) => b.intent.priority! - a.intent.priority! || score.get(b)! - score.get(a)!)
    for (const plan of group) {
      const i = plan.intent
      i.rank = ordered.length + 1
      if (plans.length > 1)
        plan.steps.unshift(
          '顺序 ' + i.rank + ' · 优先级 ' + i.priority + (parent ? ' · 前置 ' + parent.intent.type : ''),
        )
      if (parent) {
        // A model or a text reply is not a verified result. Only task chains
        // have durable completion signals that a dependent action can await.
        const incomplete = parent.intent.status === 'missing'
        if (
          parent.intent.inquiryFor ||
          i.inquiryFor ||
          !parent.calls.length ||
          (!plan.calls.length && i.status === 'matched')
        ) {
          i.status = incomplete ? 'missing' : 'blocked'
          if (i.inquiryFor) i.inquiryResult = incomplete ? 'missing_order' : 'unavailable'
          i.reason = incomplete ? '请先补充前置业务所需信息。' : '前置业务未通过或缺少可验证的执行步骤。'
          plan.calls = []
          plan.waitMs = 0
          plan.handoff = plan.reply = plan.model = undefined
          plan.steps.push(i.reason)
        }
      }
      ordered.push(plan)
      visit(children.get(plan) || [], plan)
    }
  }
  visit(roots)
  if (ordered.length !== plans.length) throw new Error('意图不能循环嵌套')
  if (open.length && ordered[0].intent.type !== 'unknown' && !ordered.some((p) => p.intent.resumesId))
    ordered[0].intent.interruptedId = open[0].id
  return ordered
}
