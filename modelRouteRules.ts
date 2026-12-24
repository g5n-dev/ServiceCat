import type { Agent } from './shared.ts'

export const maxAlternatives = 2
export const maxPreferMs = 2000

/** Shared by the editor, direct writes and workspace recovery. Never follow a mutable default. */
export function modelRouteIssue({ modelId, modelRoute }: Agent, chats: Pick<ReadonlySet<string>, 'has'>) {
  if (!modelRoute) return
  if (!modelId || !chats.has(modelId)) return '多模型路由需要指定主模型'
  const { alternatives, preferMs } = modelRoute
  if (!Array.isArray(alternatives) || !alternatives.length || alternatives.length > maxAlternatives)
    return '请选择一至两个候选模型'
  if (new Set([modelId, ...alternatives]).size !== alternatives.length + 1) return '路由模型不能重复'
  if (!alternatives.every((id) => chats.has(id))) return '请检查智能体绑定的候选模型'
  if (!Number.isInteger(preferMs) || preferMs < 0 || preferMs > maxPreferMs)
    return '优先窗口须为 0 至 2000 的整数'
}
