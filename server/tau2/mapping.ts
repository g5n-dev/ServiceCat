/**
 * Adapter-side projection from τ²-bench mock tools to the deterministic
 * ServiceCat seeded rule/capability vocabulary.
 *
 * τ-bench internal tool names (e.g. `update_task_status`) are NOT ServiceCat
 * route types. The local ServiceCat integration reuses the seeded deterministic
 * rules shipped with the workspace; this table records, per τ mock action, the
 * target ServiceCat route and a deterministic trigger phrase used to exercise
 * the real routing / task / approval / receipt pipeline without any cloud model.
 *
 * This is an adapter projection, not an official τ-bench mapping. The actual
 * produced route is always read back from the live ServiceCat State and
 * recorded on the trace; `route` here is only the regression expectation.
 */

export type ServiceCatCapability = 'read' | 'write' | 'verify' | 'transfer'

export interface RouteMapping {
  /** Target seeded ServiceCat rule/capability id. */
  route: string
  /** Capability class aligned with the τ tool kind. */
  capability: ServiceCatCapability
  /** Deterministic trigger utterance sent to the real session. */
  trigger: string
}

const ORDER_CANCEL = '取消订单 SC20260518'
const HUMAN_TRANSFER = '转人工客服'
const ORDER_QUERY = '帮我查一下订单 SC20260518 的发货状态'
const KNOWLEDGE_QUERY = '售后政策是什么'

/** τ mock action name → ServiceCat route projection. */
export const TAU_ACTION_ROUTES: Record<string, RouteMapping> = {
  create_task: { route: 'order.cancel', capability: 'write', trigger: ORDER_CANCEL },
  update_task_status: { route: 'order.cancel', capability: 'write', trigger: ORDER_CANCEL },
  get_users: { route: 'order.query', capability: 'read', trigger: ORDER_QUERY },
  check_notifications: { route: 'knowledge.query', capability: 'read', trigger: KNOWLEDGE_QUERY },
  dismiss_notification: { route: 'knowledge.query', capability: 'write', trigger: KNOWLEDGE_QUERY },
  transfer_to_human_agents: { route: 'human.transfer', capability: 'transfer', trigger: HUMAN_TRANSFER },
}

/** Fallback when the τ action has no explicit projection. */
export const UNMAPPED_ROUTE: RouteMapping = {
  route: 'unknown',
  capability: 'read',
  trigger: KNOWLEDGE_QUERY,
}

export function mapAction(actionName: string): RouteMapping {
  return TAU_ACTION_ROUTES[actionName] ?? UNMAPPED_ROUTE
}
