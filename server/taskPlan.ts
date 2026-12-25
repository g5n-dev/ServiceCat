import { inScope } from './brief.ts'
import { createHash } from 'node:crypto'
import type { Capability, Intent, Session, State, Task } from '../shared.ts'
import { effectivePolicy, orderNumbers, revisedText, unconfirmedDemoOrder } from './intent.ts'
import { topicTaskAllowed } from './topic.ts'
import { ToolError } from './tools.ts'

// An operator approves a specific plan. Changes to the rule, selected flow or
// endpoint between validation and dispatch require a fresh plan and approval.
export function digest(state: State, session: Session, intent: Intent, cap: Capability) {
  const agent = state.agents.find((a) => a.id === session.agentId)
  const rule = state.rules.find((r) => r.id === intent.ruleId)
  const flow = state.flows.find((f) => f.id === agent?.flowId)
  // Retain the digest of unbound jobs across upgrades. Bound jobs require
  // fresh approval after a connection or its credentials have changed.
  const config: unknown[] = [cap, rule, flow]
  if (cap.connectionId) config.push(state.connections?.find((c) => c.id === cap.connectionId))
  return createHash('sha256').update(JSON.stringify(config)).digest('hex')
}

// The shared preflight has no access to the scheduler, vault or transport.
export function inspectPlan(
  state: State,
  session: Session | undefined,
  intent: Intent | undefined,
  job: Task,
) {
  const agent = state.agents.find((a) => a.id === session?.agentId)
  const cap = state.capabilities.find((c) => c.id === job.capabilityId)
  if (
    !session ||
    !!job.sandbox !== !!session.simulation?.sandbox ||
    !intent ||
    !inScope(session.brief, intent, cap?.id) ||
    !agent?.enabled ||
    !cap?.enabled ||
    !agent.capabilityIds.includes(cap.id) ||
    !topicTaskAllowed(state, agent, intent, cap.id) ||
    job.agentId !== agent.id ||
    digest(state, session, intent, cap) !== job.fingerprint
  ) {
    return '能力配置或授权已变更，请重新发起请求。'
  }
  // Older queued or approved jobs can contain a fixture order from the
  // previous planner. Validate against the original customer message.
  if (cap.kind !== 'builtin' && unconfirmedDemoOrder(intent, job.input.orderId)) {
    const input = session.messages.findLast((m) => m.role === 'user' && m.id === intent.messageId)
    if (
      !input ||
      !orderNumbers(revisedText(input.text, state.interruption)).includes(String(job.input.orderId))
    ) {
      return '请提供订单号后重新发起请求。'
    }
  }
  const policy = effectivePolicy(state, agent.id, session.brief)
  if (intent.confidence < policy.minConfidence) {
    return '最新策略已提高意图阈值，请重新发起请求。'
  }

  return { session, cap, policy }
}

// The caller supplies the order book. Exploration passes a private copy of a single order.
export function orderAction(orders: State['orders'], job: Pick<Task, 'capabilityId' | 'input'>) {
  const id = job.capabilityId
  const order = orders?.find((x) => x.id === job.input.orderId)
  if (!order) throw new ToolError('未找到订单 ' + job.input.orderId + '，请核对订单号。')
  const prefix = '订单 ' + order.id + ' '
  const details = () => ({ orderId: order.id, status: order.status, address: order.address })
  if (id === 'order.query' || id === 'logistics.query')
    return {
      ...details(),
      ...(order.status === '已发货' && {
        carrier: '顺丰速运',
        tracking: 'SF1438270965210',
        location: '杭州转运中心',
        eta: '预计明天送达',
      }),
      ...(id === 'logistics.query' && order.status === '已发货' && { status: '运输中' }),
      message:
        prefix +
        '当前状态为「' +
        order.status +
        '」。' +
        (order.status === '已发货'
          ? id === 'logistics.query'
            ? '包裹已到达杭州转运中心，预计明天送达。'
            : '包裹正在运输途中。'
          : ''),
    }
  if (job.input.shipping_status === 'not_shipped' && order.status !== '未发货')
    throw new ToolError('订单状态已变更，未执行条件操作。')
  if (id === 'order.cancel') {
    if (order.status !== '未发货') throw new ToolError('订单已发货或已关闭，无法取消。')
    order.status = '已取消'
    return { ...details(), message: prefix + '已取消。' }
  }
  if (id === 'order.address') {
    if (order.status !== '未发货' || !job.input.address) throw new ToolError('地址为空或订单已无法修改。')
    order.address = String(job.input.address)
    return { ...details(), message: prefix + '的收货地址已更新。' }
  }
  if (id === 'order.refund') {
    if (order.status === '已退款') throw new ToolError('该订单已退款。')
    order.status = '已退款'
    return { ...details(), message: prefix + '已退款。' }
  }
  throw new ToolError('没有注册该内建能力')
}
