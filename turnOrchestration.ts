import type { InterruptCause } from './conversation.ts'
import type { Turn } from './turns.ts'

export const controlLabels = {
  yield: '让出话轮',
  interrupt: '中断话轮',
  no_response: '无响应',
  none: '保持话权',
  pending: '尚在等待',
  failed: '编排异常',
  unknown: '证据不足',
} as const
export type Control = keyof typeof controlLabels
export type Decision = {
  kind: Control
  source: string
  reason: string
  at?: number
}

const interrupts: Record<InterruptCause, string> = {
  asr_partial: '临时转写触发打断',
  new_input: '新一轮输入取代生成',
  correct: '客户纠正了当前请求',
  stop: '客户要求停止',
  topic: '客户切换了话题',
  request: '收到显式打断请求',
  transition: '会话状态变更停止生成',
  takeover: '人工接管停止生成',
  pause: '会话暂停停止生成',
  end: '会话结束停止生成',
  media: '语音通道停止当前生成',
  recovered: '重启恢复时上一轮未完成',
  realtime_cancelled: '端到端响应中途取消',
}

// Events are already correlated by buildTurns. An explicit but mismatching
// turn ID must never fall through to a shared trace. Do not use wall-clock
// age or a later turn to infer a timeout, an ACK, or a successful transfer.
export function orchestration(turn: Turn): Decision {
  const { input, session } = turn
  const info = input.caseInfo
  const record = info?.orchestration
  const cause = record?.reason
  if (info?.backchannel === true)
    return { kind: 'none', source: '附和策略', reason: '仅记录附和，未发起新回复', at: input.createdAt }

  let completedAt: number | undefined
  let failed: Decision | undefined
  let interrupted: Decision | undefined
  let human = cause === 'human' || info?.voiceRouting?.reason === 'human'
  for (const { type, data, time } of turn.events) {
    if (data.turnId && data.turnId !== input.id) continue
    if (type === 'interaction.backchannel' && data.messageId === input.id)
      return { kind: 'none', source: '附和策略', reason: '仅记录附和，未发起新回复', at: time }
    if (type === 'message.user' && data.messageId === input.id) human = true
    if (type === 'response.generated') completedAt = time
    if (type === 'sim.interrupted' && data.turnId === input.id)
      interrupted = { kind: 'interrupt', source: '终端下行', reason: '终端播报链路被中断', at: time }
    if (type === 'runtime.interrupted' && data.generation === true)
      interrupted ??= { kind: 'interrupt', source: '对话引擎', reason: '回复生成被中断', at: time }
    if (type === 'runtime.recovered' && data.generation === true)
      interrupted ??= { kind: 'interrupt', source: '对话引擎', reason: interrupts.recovered, at: time }
    if (type === 'response.failed')
      failed = { kind: 'failed', source: '对话引擎', reason: '回复保存失败', at: time }
    if (type === 'model.failed' && data.routeDisposition !== 'discarded')
      failed = { kind: 'failed', source: '对话模型', reason: '模型调用失败', at: time }
    // A rejected parallel candidate with a winning fallback is not a failed turn.
    if (type === 'voice.failed' && data.turnId === input.id && !data.reason)
      failed = { kind: 'failed', source: '语音通道', reason: '语音处理或下行失败', at: time }
    if (type === 'tts.failed' && data.turnId === input.id && data.manual !== true)
      failed = { kind: 'failed', source: '语音合成', reason: '语音合成失败', at: time }
  }
  if (record && cause && Object.hasOwn(interrupts, cause))
    return {
      kind: 'interrupt',
      source: '对话引擎',
      reason: interrupts[cause as InterruptCause],
      at: record.at,
    }
  if (record && (cause === 'empty' || cause === 'timeout'))
    return {
      kind: 'no_response',
      source: '对话模型',
      reason: cause === 'timeout' ? '模型请求超时' : '模型完成但未返回文本',
      at: record.at,
    }
  if (cause === 'save_failed')
    return { kind: 'failed', source: '对话引擎', reason: '回复保存失败', at: record?.at }
  if (cause === 'model_unavailable')
    return { kind: 'failed', source: '对话模型', reason: '本轮无法使用指定模型', at: record?.at }
  if (cause === 'model_failed')
    return { kind: 'failed', source: '对话模型', reason: '模型调用失败', at: record?.at }
  if (failed) return failed
  if (info?.model?.failed === true || info?.modelDecision?.reason === 'failed')
    return { kind: 'failed', source: '对话模型', reason: '模型调用失败' }
  if (interrupted) return interrupted
  if (info?.interrupted === true || info?.modelDecision?.reason === 'cancelled')
    return { kind: 'interrupt', source: '对话引擎', reason: '回复生成被中断' }
  if (cause === 'realtime_pending' && session.status === 'active')
    return { kind: 'pending', source: '端到端语音', reason: '仍在处理本轮输入', at: record?.at }
  if (input.streaming || session.pendingReply?.turnId === input.id || turn.responses.some((m) => m.streaming))
    return { kind: 'pending', source: '对话引擎', reason: '仍在处理本轮输入' }
  if (
    cause === 'handoff' ||
    turn.jobs.some((j) => j.capabilityId === 'human.transfer' && j.status === 'completed')
  )
    return { kind: 'yield', source: '人工接管', reason: '话轮已交给人工坐席', at: record?.at ?? completedAt }
  const response = turn.responses.find((m) => m.role === 'assistant' || m.role === 'operator')
  if (response?.role === 'operator')
    return { kind: 'yield', source: '人工坐席', reason: '坐席已提交回复', at: response.createdAt }
  if (human)
    return session.status === 'ended'
      ? { kind: 'no_response', source: '人工坐席', reason: '会话结束前未记录坐席回复' }
      : { kind: 'pending', source: '人工坐席', reason: '尚未记录坐席回复' }
  const latency = info?.latency
  const voice = info?.voiceRouting
  const native = voice?.playback ? voice.playback === 'audio' : voice?.engine === 'realtime'
  // Realtime latency starts at the end of speech before input acceptance.
  // Its committed reply has a genuine publication time, unlike text drafts.
  const at =
    completedAt ??
    (native ? response?.createdAt : undefined) ??
    (latency !== undefined && Number.isFinite(latency) && latency >= 0
      ? input.createdAt + latency
      : undefined)
  if (response && at !== undefined) {
    if (!response.text.trim() && !response.attachments?.length && !response.card)
      return { kind: 'no_response', source: '对话引擎', reason: '生成结束但回复为空', at }
    return {
      kind: 'yield',
      source: native ? (info?.voiceRouting?.mode === 'parallel' ? '实时问候音频' : '端到端语音') : '对话引擎',
      reason: '已提交回复，等待下一轮输入',
      at,
    }
  }
  if (
    turn.jobs.some((j) =>
      ['created', 'queued', 'running', 'verifying', 'paused', 'waiting_approval'].includes(j.status),
    )
  )
    return { kind: 'pending', source: '工具执行', reason: '本轮任务尚未结束' }
  return { kind: 'unknown', source: '历史记录', reason: '缺少可验证的终态记录' }
}

export function orchestrationGroups(turns: Turn[]) {
  const groups = new Map<Control, Turn[]>()
  for (const kind of Object.keys(controlLabels) as Control[]) groups.set(kind, [])
  for (const t of turns) groups.get(orchestration(t).kind)!.push(t)
  return groups
}

export const controlCodes: Record<Control, string> = {
  yield: 'Yield',
  interrupt: 'Interrupt',
  no_response: 'No response',
  none: 'None',
  pending: 'Pending',
  failed: 'Failed',
  unknown: 'Unknown',
}
