import type { KnowledgeSearch } from './knowledgeQuery.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { State, Task } from '../shared.ts'
import type { ExplorationResult } from '../exploration.ts'
import { inspectPlan, orderAction } from './taskPlan.ts'
import { resolveCapability } from './connections.ts'
import { prepare } from './tools.ts'

export const stamp = (values: unknown) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const operations = new Map([
  ['order.cancel', '已在副本中模拟取消订单'],
  ['order.refund', '已在副本中模拟退款'],
  ['order.address', '已在副本中模拟修改地址'],
  ['order.query', '订单副本校验通过'],
  ['logistics.query', '订单副本校验通过'],
])
const knownStatus = new Set(['未发货', '已发货', '已取消', '已退款'])
const knownActions = new Set([...operations.keys(), 'human.transfer', 'knowledge.query'])

// A preflight is a pure projection. It cannot invoke a tool, change a task or
// post a customer receipt. Only the fixed vocabulary in summary goes to a model.
export function simulate(state: State, job: Task, search?: KnowledgeSearch) {
  const session = state.sessions.find((s) => s.id === job.sessionId)
  const intent = session?.intents.find((i) => i.id === job.intentId)
  const plan = inspectPlan(state, session, intent, job, search)
  const cap = typeof plan === 'string' ? undefined : plan.cap
  const prior = job.dependsOn
    ? state.tasks.find((t) => t.id === job.dependsOn && t.sessionId === job.sessionId)
    : undefined
  const successors = state.tasks.filter((t) => t.sessionId === job.sessionId && t.dependsOn === job.id)
  const checks: ExplorationResult['checks'] = []
  let orderStatus: string | undefined
  if (!cap) checks.push({ kind: 'plan', status: 'blocked', detail: '原计划已失效' })
  else {
    checks.push({ kind: 'plan', status: 'pass', detail: '授权与策略校验通过' })
    if (job.dependsOn && prior?.status !== 'completed')
      checks.push({ kind: 'plan', status: 'unknown', detail: '前置任务尚未完成' })
    if (job.receipt)
      checks.push({ kind: 'external', status: 'unknown', detail: '端侧已有执行回执，仅审核后续步骤' })
    else if (cap.kind !== 'builtin') {
      try {
        prepare(resolveCapability(state, cap), job.input, job.orderOperation ?? null)
        checks.push({ kind: 'binding', status: 'pass', detail: '参数校验通过' })
      } catch {
        checks.push({ kind: 'binding', status: 'blocked', detail: '参数校验失败' })
      }
      checks.push({ kind: 'external', status: 'unknown', detail: '仅校验请求，未调用外部服务' })
    } else if (cap.id === 'order.query' && intent?.inquiryFor) {
      checks.push({ kind: 'order', status: 'unknown', detail: '审批后才能查询会话内的操作记录' })
    } else if (operations.has(cap.id)) {
      const order = state.orders?.find((o) => o.id === job.input.orderId)
      orderStatus = order && knownStatus.has(order.status) ? order.status : '未知'
      try {
        orderAction(order ? [{ ...order }] : [], job)
        checks.push({ kind: 'order', status: 'pass', detail: operations.get(cap.id)! })
      } catch {
        checks.push({ kind: 'order', status: 'blocked', detail: '订单副本校验未通过' })
      }
    } else checks.push({ kind: 'binding', status: 'unknown', detail: '未执行业务操作' })
  }
  const summary = {
    action: cap?.kind === 'builtin' && knownActions.has(cap.id) ? cap.id : (cap?.kind ?? 'unknown'),
    phase: job.receipt?.withdrawalAt
      ? 'withdrawal_review'
      : job.receipt
        ? 'receipt_review'
        : 'before_execution',
    risk: cap?.risk,
    orderStatus,
    predecessors: job.dependsOn ? 1 : 0,
    successors: successors.length,
    checks: checks.map(({ kind, status }) => ({ kind, status })),
  }
  const snapshot = stamp([
    summary,
    job.updatedAt,
    job.receipt?.receiptId,
    job.receipt?.withdrawalAt,
    job.input,
    job.fingerprint,
    prior?.status,
    state.policyRevision,
  ])
  return { summary, checks, snapshot }
}

const text = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
const findings = z.strictObject({
  advice: z.enum(['review', 'clarify', 'decline']),
  rationale: text,
  steps: z.array(text).min(1).max(4),
})
export const schema = z.toJSONSchema(findings)
export const instruction =
  '你在只读沙箱中辅助人工审批。withdrawal_review 表示客户要求撤回，请先核实端侧结果，不得假设已撤销。receipt_review 表示端侧报告已经执行，仅建议如何核对回执、停止或放行后续步骤，禁止重做或假定已撤销。只能解释检查，给出 1 至 4 步人工复核建议。blocked 是明确阻断，unknown 必须核实。分别考虑放行前提和拒绝或补充资料的路径。不得宣称已操作或指示绕过审批，不得给出代码、命令或链接。只返回 JSON，格式 {"advice":"review 或 clarify 或 decline","rationale":"简短理由","steps":["建议"]}，中文每项最多 100 字。'
export function parseFindings(raw: string, checks: ExplorationResult['checks']) {
  if (raw.length > 6000) return
  try {
    const value = findings.parse(JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')))
    if (checks.some((c) => c.status === 'blocked') && value.advice !== 'decline') return
    return value
  } catch {
    return
  }
}
