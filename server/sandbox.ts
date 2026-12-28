import { z } from 'zod'
import { reportEncoder } from './reportEncoding.ts'
import { routeResult } from '../routing.ts'
import { maxSandboxBytes, type Sandbox, type SandboxEvaluation } from '../sandbox.ts'
import type { Capability, Evaluation, State } from '../shared.ts'
import { resolveCapability } from './connections.ts'
import { prepareEvaluations } from './evaluationContext.ts'
import type { KnowledgeSearch } from './knowledgeQuery.ts'
import { replayCheckpoint } from './replayCheckpoint.ts'
import { readTurnHistory } from './turnHistory.ts'
import { modelOrderReply } from './orderReply.ts'
import { turnModelPlan } from './intentPlan.ts'
import { checkOrderResult, type OrderScope } from './orderConnector.ts'
import { prepare, ToolError, httpResult, mapReply } from './tools.ts'

const tool = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('success'), result: z.json().nonoptional() }),
  z.strictObject({ kind: z.literal('failure'), error: z.string().trim().min(1).max(500) }),
  z.strictObject({ kind: z.literal('timeout') }),
])
// Bound the raw input before recursively validating JSON, including malformed
// drafts whose unknown keys would otherwise get discarded during parsing.
function withinBudget(value: unknown) {
  try {
    const raw = JSON.stringify(value)
    if (!raw || Buffer.byteLength(raw) > maxSandboxBytes) return false
    const stack: [unknown, number][] = [[value, 0]]
    while (stack.length) {
      const [item, depth] = stack.pop()!
      if (depth > 64) return false
      if (item && typeof item === 'object')
        for (const child of Object.values(item)) stack.push([child, depth + 1])
    }
    return true
  } catch {
    return false
  }
}
export const sandboxSchema = z
  .unknown()
  .refine(withinBudget, '沙盒配置不能超过 64 KiB 或 64 层')
  .pipe(
    z.strictObject({
      tools: z.record(z.string().regex(/^[\w.:-]{1,128}$/), tool),
      model: z.string().trim().min(1).max(8000).optional(),
    }),
  )

export function mockResult(
  sandbox: Sandbox,
  capability: Capability,
  input: Record<string, unknown> = {},
  scope?: OrderScope,
): unknown {
  const { id } = capability
  const mock = Object.hasOwn(sandbox.tools, id) ? sandbox.tools[id] : undefined
  if (!mock) throw new ToolError('沙盒未配置模拟数据 · ' + id)
  if (mock.kind === 'timeout') throw new ToolError('沙盒模拟超时 · ' + id)
  if (mock.kind === 'failure') throw new ToolError('沙盒模拟失败 · ' + mock.error)
  // Tool mocks describe the decoded business result, not an MCP or A2A envelope.
  const result = checkOrderResult(capability, input, mock.result, 200, scope)
  return mapReply(capability, capability.kind === 'http' ? httpResult(result) : result)
}

// Never hand a batch evaluation to the live scheduler. Reuse exactly its
// planning, argument binding and schema checks without creating jobs or receipts.
function sandboxRow(
  state: State,
  sandbox: Sandbox,
  search?: KnowledgeSearch,
  read = readTurnHistory,
  append?: (row: string) => void,
) {
  const capabilities = new Map(state.capabilities.map((c) => [c.id, c]))
  let bytes = 2 // brackets around the result array
  const prepareSample = prepareEvaluations(state, search, read)
  return (item: Evaluation): SandboxEvaluation => {
    const context = prepareSample(item)
    const plans = context.plan()
    const route = routeResult(
      plans.map((p) => p.intent),
      item.expected,
    )
    const steps: SandboxEvaluation['steps'] = []
    const failures = new Set<string>()
    for (const { intent, calls, inputText, externalOrder } of plans) {
      if (intent.parentIntentId && failures.has(intent.parentIntentId)) {
        failures.add(intent.id)
        continue
      }
      for (const call of calls) {
        const cap = capabilities.get(call.id)!
        if (cap.kind === 'builtin') continue
        let prepared = false
        try {
          const input = {
            text: inputText || item.text,
            intent: intent.type,
            ...intent.entities,
          }
          const scope = externalOrder?.id === cap.id ? externalOrder.operation : null
          prepare(resolveCapability(state, cap), input, scope)
          prepared = true
          steps.push({
            capabilityId: cap.id,
            status: 'simulated',
            result: mockResult(sandbox, cap, input, scope),
          })
        } catch (error) {
          const missing = prepared && !Object.hasOwn(sandbox.tools, cap.id)
          steps.push({
            capabilityId: cap.id,
            status: missing ? 'skipped' : 'failed',
            error: error instanceof ToolError ? error.message : '请检查服务地址及参数',
          })
          failures.add(intent.id)
          break
        }
      }
    }
    const agent = state.agents.find((a) => a.id === item.agentId)
    const hasChat =
      !!sandbox.model ||
      state.models.some((m) => m.kind === 'chat' && (agent?.modelId ? m.id === agent.modelId : m.active))
    const modelPlan = turnModelPlan(plans, item.text, hasChat)
    if (modelPlan && !failures.has(modelPlan.node.intent.id)) {
      if (modelPlan.error) {
        steps.push({ capabilityId: '$model', status: 'failed', error: modelPlan.error })
        failures.add(modelPlan.node.intent.id)
      } else if (sandbox.model)
        steps.push({
          capabilityId: '$model',
          status: 'simulated',
          result: modelOrderReply(modelPlan.node, sandbox.model),
        })
      else {
        steps.push({ capabilityId: '$model', status: 'skipped', error: '沙盒未配置模拟模型回复' })
        failures.add(modelPlan.node.intent.id)
      }
    }
    const { blockedReason: _, ...input } = item
    const blocked = plans.find((plan) => plan.intent.status === 'blocked')
    const result = {
      ...input,
      ...(!context.contextError && blocked?.intent.reason && { blockedReason: blocked.intent.reason }),
      ...route,
      passed: route.passed && !failures.size,
      at: Date.now(),
      steps,
      ...(context.contextCount !== undefined && { contextCount: context.contextCount }),
      ...(context.contextError && { contextError: context.contextError }),
    }
    const json = JSON.stringify(result)
    bytes += Buffer.byteLength(json) + Number(bytes > 2)
    if (bytes > 8 * 1024 * 1024) throw Error('沙盒评估结果超过 8 MiB，请缩短模拟数据')
    append?.(json)
    return result
  }
}

export function evaluateSandbox(
  state: State,
  sandbox: Sandbox,
  search?: KnowledgeSearch,
): SandboxEvaluation[] {
  return state.evaluations.map(sandboxRow(state, sandbox, search))
}

// Simulations do not stage or commit any formal results.
export async function evaluateSandboxAsync(
  state: State,
  sandbox: Sandbox,
  search: KnowledgeSearch | undefined,
  signal: AbortSignal,
  checkpoint = replayCheckpoint(signal),
  read = readTurnHistory,
): Promise<SandboxEvaluation[]> {
  const results: SandboxEvaluation[] = []
  const evaluate = sandboxRow(state, sandbox, search, read)
  await runRows(state, signal, checkpoint, (item) => {
    results.push(evaluate(item))
  })
  return results
}

async function runRows(
  state: State,
  signal: AbortSignal,
  checkpoint: ReturnType<typeof replayCheckpoint>,
  consume: (item: Evaluation) => void | Promise<void>,
) {
  signal.throwIfAborted()
  for (const item of state.evaluations) {
    const drain = consume(item)
    if (drain) await drain
    const pause = checkpoint()
    if (pause) await pause
  }
  signal.throwIfAborted()
}

// Reuse the exact bytes counted by the budget. Buffer each row on its
// own slice. Nothing is sent until the caller checks the complete report.
export async function encodeSandbox(
  state: State,
  sandbox: Sandbox,
  search: KnowledgeSearch,
  signal: AbortSignal,
  checkpoint: ReturnType<typeof replayCheckpoint>,
  read: typeof readTurnHistory,
  compress = false,
) {
  const encoder = reportEncoder(compress, signal)
  let first = true
  try {
    let drain: Promise<void> | undefined
    const evaluate = sandboxRow(state, sandbox, search, read, (json) => {
      drain = encoder.write(Buffer.from((first ? '[' : ',') + json))
      first = false
    })
    await runRows(state, signal, checkpoint, (item) => {
      evaluate(item)
      return drain
    })
    await encoder.write(Buffer.from(first ? '[]' : ']'))
    return await encoder.finish()
  } finally {
    encoder.close()
  }
}
