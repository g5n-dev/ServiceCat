import { ModelError } from './model-transport.ts'
import type { Generation, Generate, TokenCounts } from '../models.ts'
import type { RaceInput } from './race.ts'

// Deterministic local fixtures for offline race runs and CI gates.
// No network, no real model, no credential. These replies are test doubles;
// they must never be read as a real-cloud quality ranking.

export type FixtureScript = {
  reply?: string
  error?: string
  kind?: 'upstream' | 'timeout'
  delayMs?: number
  tokens?: { input: number; output: number }
}

export const defaultFixtureScripts: Record<string, FixtureScript> = {
  'fixture-good-a': { tokens: { input: 12, output: 18 } },
  'fixture-good-b': { tokens: { input: 12, output: 9 } },
  'fixture-flaky': { kind: 'upstream', error: '夹具模拟上游 500' },
}

// A fixture transport resolves the script by modelId, falling back to an echo
// reply. Errors are thrown as ModelError so the engine classifies them the
// same way a live upstream failure would be classified.
export function fixtureTransport(
  scripts: Record<string, FixtureScript> = defaultFixtureScripts,
  fallback?: FixtureScript,
): Generate {
  return async (args) => {
    const script = scripts[args.modelId] ?? fallback
    if (!script) throw new ModelError('夹具未配置该模型脚本 · ' + args.modelId, 400)
    if (script.kind === 'timeout') throw new ModelError('夹具模拟调用超时', 504)
    if (script.error) throw new ModelError(script.error, 502)
    if (script.delayMs) await new Promise((resolve) => setTimeout(resolve, script.delayMs))
    const lastUser = [...args.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    const text = script.reply ?? lastUser
    const tokens: TokenCounts = {
      input: script.tokens?.input ?? 0,
      output: script.tokens?.output ?? 0,
      total: (script.tokens?.input ?? 0) + (script.tokens?.output ?? 0),
    }
    const output: Generation = {
      text,
      inputTokens: tokens.input ?? 0,
      outputTokens: tokens.output ?? 0,
      usage: tokens,
    }
    args.onToken?.(output.text, 'buffered')
    return output
  }
}

// Deterministic offline dataset used by scripts/race-gate.ts and tests.
export const gateDataset: RaceInput[] = [
  {
    caseKey: 'refund-status',
    user: '查一下订单 SC20260519 的退款进度',
    expected: { keywords: ['订单', '退款'], route: 'order.query' },
  },
  {
    caseKey: 'address-change',
    user: '我想把收货地址改成朝阳区建国路 88 号',
    expected: { keywords: ['地址'], route: 'order.address' },
  },
  {
    caseKey: 'knowledge-return',
    user: '你们的退货政策是什么',
    expected: { keywords: ['退货'], route: 'knowledge.query' },
  },
]
