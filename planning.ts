// A planning profile is versioned separately from its host's conversation prompt.
// Only registered reads have a worker. Model output never becomes a tool argument.
export const plannerTools = ['order.query', 'logistics.query', 'knowledge.query'] as const
export type PlannerTool = (typeof plannerTools)[number]
export const workerNames: Record<PlannerTool, string> = {
  'order.query': '订单查询',
  'logistics.query': '物流查询',
  'knowledge.query': '知识检索',
}
export const plannerChannels = {
  manual: '仅独立试跑',
  chat: '文字对话',
  voice: '语音对话',
  both: '文字和语音',
}
export type PlanningAgent = {
  id: string
  version: number
  name: string
  agentId: string
  channel: keyof typeof plannerChannels
  modelId: string
  reviewerId: string
  instruction: string
  tools: PlannerTool[]
  strategy: 'priority' | 'mcts'
  iterations: number
  maxReads: number
  parallel: number
  timeoutMs: number
  verification: 'receipt' | 'crosscheck'
  replans: number
  fallback: 'clarify' | 'human'
  format: 'concise' | 'sources'
}
export const defaultPlanner = (agentId: string): PlanningAgent => ({
  id: '',
  version: 0,
  name: '服务查询规划',
  agentId,
  channel: 'manual',
  modelId: '',
  reviewerId: '',
  instruction: '',
  tools: [...plannerTools],
  strategy: 'mcts',
  iterations: 48,
  maxReads: 4,
  parallel: 2,
  timeoutMs: 10000,
  verification: 'crosscheck',
  replans: 1,
  fallback: 'clarify',
  format: 'sources',
})
export function usesPlanner(channel: PlanningAgent['channel'], voice: boolean) {
  return channel === 'both' || channel === (voice ? 'voice' : 'chat')
}

export const plannerNodes = {
  goal: '目标理解',
  decompose: '任务拆解',
  strategy: '策略选择',
  execute: '工具执行',
  evaluate: '结果评估',
  replan: '动态重规划',
  merge: '回复汇合',
}
export type PlannerNode = keyof typeof plannerNodes
export const plannerReasons = {
  accepted: '已核对用户目标与查询权限',
  manual: '独立试跑，不向客户发送消息',
  guarded: '此请求由原有业务流程或审批处理',
  denied: '此请求不在授权的只读范围内',
  disabled: '工具不可用或策略不允许查询',
  uncertain: '缺少明确的订单号或查询目标',
  changed: '配置或授权已变化，已停止查询',
  local: '根据本轮目标和已启用规则拆解',
  suggested: '已核对规划模型建议',
  rejected: '模型建议未通过校验，采用本地规则',
  unavailable: '模型暂不可用，采用本地规则',
  priority: '按工具优先级派发',
  mcts: '按树搜索结果派发',
  dispatched: '已提交只读任务',
  completed: '已取得任务回执',
  failed: '未取得有效任务回执',
  taskRejected: '任务未保存，本次查询未派发',
  empty: '缺少可验证的查询结果',
  verified: '结果已核实',
  review: '评估模型建议复核',
  noShipment: '没有在途信息，需复核订单状态',
  alternate: '追加同一订单的状态查询',
  pending: '调整次序，先处理剩余独立任务',
  exhausted: '没有其他已授权的查询路径',
  limit: '已达到本轮查询上限',
  replanLimit: '已达到重规划上限',
  merged: '已汇合全部核实结果',
  partial: '仅汇合已核实的部分结果',
  clarify: '建议补充查询信息',
  human: '建议转人工核实',
  timeout: '已达到本轮时间上限',
  cancelled: '本轮已打断，停止后续查询',
  recovered: '服务重启，未重复派发任务',
  saveFailed: '回复保存失败',
}
export type PlannerReason = keyof typeof plannerReasons
export const plannerStates = {
  running: '运行中',
  completed: '已完成',
  partial: '部分完成',
  blocked: '未执行',
  cancelled: '已中断',
  failed: '未完成',
  bypassed: '沿用原流程',
}
export type PlannerState = keyof typeof plannerStates
// A position refers to the original input, never a value supplied by a model.
export type PlannedRead = { tool: PlannerTool; subject: number; part?: number }
export type SearchScore = PlannedRead & { visits: number; value: number }
export type PlannerStep = {
  node: PlannerNode
  round: number
  start: number
  duration?: number
  status: 'running' | 'done' | 'warning' | 'blocked' | 'cancelled'
  reason: PlannerReason
  reads?: PlannedRead[]
  verdicts?: PlannerReason[]
  scores?: SearchScore[]
  taskId?: string
  modelId?: string
  modelIssue?: 'rejected' | 'unavailable'
}
export type PlanningTrace = {
  profile: PlanningAgent
  hostName: string
  models: { id: string; name: string; model: string }[]
  source: 'studio' | 'conversation'
  start: number
  duration?: number
  status: PlannerState
  limit: number
  parallel: number
  timeoutMs: number
  steps: PlannerStep[]
}
export function readKey(read: PlannedRead) {
  return [read.tool, read.subject, read.part ?? 0].join('/')
}
export function isPlannerTool(value: string): value is PlannerTool {
  return plannerTools.some((tool) => tool === value)
}
