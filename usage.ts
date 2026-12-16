import type { EventRecord } from './execution.ts'
import { tokenCount, tokenUsage, type TokenCounts } from './models.ts'
export type { TokenCounts, TokenField } from './models.ts'
export type TokenPrices = { inputPrice: number; outputPrice: number }

export type ModelUsage = { id: string; model: string; count: number; input: number; output: number }
export type TokenScene = 'chat' | 'copilot' | 'evidence' | 'prompt' | 'exploration' | 'training' | 'other'
export type TokenBucket = ModelUsage & {
  day: string
  scene: TokenScene
  total: number
  reported: number
  partial: number
  missing: number
  inputReported: number
  outputReported: number
  totalReported: number
  local: number
  mixed: number
  inputEstimated: number
  outputEstimated: number
  totalEstimated: number
  tenantId?: string
}
export type TokensReport = {
  today: string
  days: number
  timeZone: string
  rows: TokenBucket[]
  tenants?: { id: string; name: string }[]
}

export function tokenScene(event: EventRecord): TokenScene {
  const { scene, source } = event.data
  if (
    scene === 'chat' ||
    scene === 'copilot' ||
    scene === 'evidence' ||
    scene === 'prompt' ||
    scene === 'exploration' ||
    scene === 'training'
  )
    return scene
  if (source === 'prompt.preview') return 'prompt'
  return !scene && event.sessionId ? 'chat' : 'other'
}

export function tokenCounts(event: EventRecord): TokenCounts {
  const input = tokenCount(event.data.inputTokens)
  const output = tokenCount(event.data.outputTokens)
  const total = tokenCount(event.data.totalTokens)
  // Older transports filled absent counts with zero. Only an explicit
  // measurement can distinguish a genuine zero-token response.
  if (input === 0 && output === 0 && total === null && event.data.usageReported !== true)
    return { input: null, output: null, total: null }
  const counts = tokenUsage(input, output, total)
  const flags = event.data.estimatedTokens
  if (Array.isArray(flags)) {
    const estimated = (['input', 'output', 'total'] as const).filter(
      (k) => counts[k] !== null && flags.includes(k),
    )
    if (total === null && counts.total !== null && estimated.length && !estimated.includes('total'))
      estimated.push('total')
    if (estimated.length) counts.estimated = estimated
  }
  return counts
}

export function modelUsage(event: EventRecord): ModelUsage {
  // Never use approximated consumption or a personal subscription to
  // enforce the workspace spending limit.
  const { input, output, estimated } = tokenCounts(event)
  const id = String(event.data.modelId || event.data.model || '未记录')
  return {
    id,
    model: String(event.data.model || id),
    count: event.data.personalPlan === true ? 0 : 1,
    input: event.data.personalPlan === true || estimated?.includes('input') ? 0 : (input ?? 0),
    output: event.data.personalPlan === true || estimated?.includes('output') ? 0 : (output ?? 0),
  }
}

export function estimate(rows: ModelUsage[], prices: TokenPrices) {
  let input = 0,
    output = 0,
    count = 0
  for (const row of rows) {
    input += row.input
    output += row.output
    count += row.count
  }
  return { input, output, count, total: (input * prices.inputPrice + output * prices.outputPrice) / 1e6 }
}
