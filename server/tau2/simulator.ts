/**
 * User simulator model contract for the τ²-bench adapter.
 *
 * Upstream (`src/tau2/user/user_simulator.py`) ships an LLM-based
 * `HalfDuplexUser` that takes its own `llm` config (a simulator-side model),
 * separate from the agent model. This adapter keeps the same seam: the
 * simulator model is resolved explicitly, and the agent model is only inherited
 * after a transport-protocol check.
 *
 * Protocol guard
 * --------------
 * The local ServiceCat transport currently speaks OpenAI-compatible
 * `/chat/completions`. Some OpenAI models are Responses-API-only and cannot be
 * served over chat/completions:
 *   - `o3`, `o4-mini`, `o4-mini-deep-research`
 * Inheriting such a model into a chat/completions user simulator would fail at
 * call time, so the resolver rejects it and falls back to the deterministic
 * scripted user unless an explicit chat-compatible simulator override is
 * configured.
 *
 * Model presets and the Responses-API transport belong to the multi-model
 * worker; this module only consumes the existing model reference and validates
 * the protocol before the simulator is wired.
 */

import type { Message, Task } from './protocol.ts'

export type SimulatorProtocol = 'chat' | 'responses' | 'unknown'

export interface SimulatorModelRef {
  modelId: string
  provider: string
  model: string
  protocol: SimulatorProtocol
  apiKeyPresent: boolean
}

export type ScriptedReason =
  | 'no-model'
  | 'no-key'
  | 'responses-only-inherited'
  | 'responses-only-explicit'
  | 'unknown-protocol'

export type SimulatorResolution =
  | { mode: 'scripted'; reason: ScriptedReason; modelId: string | null; inherited: boolean }
  | { mode: 'llm'; model: SimulatorModelRef; inherited: boolean }

/**
 * Responses-API-only OpenAI models. Kept here as a validation guard only;
 * this is not a model preset catalog and does not configure any UI transport.
 */
export const RESPONSES_ONLY_MODELS = new Set(['o3', 'o4-mini', 'o4-mini-deep-research'])

/** Classify the transport protocol a model can be served over. */
export function modelProtocol(model: string, provider: string): SimulatorProtocol {
  if (RESPONSES_ONLY_MODELS.has(model.trim().toLowerCase())) return 'responses'
  if (provider === 'openai' || provider === 'ollama' || provider === 'dashscope') return 'chat'
  return 'unknown'
}

export function isResponsesOnly(model: SimulatorModelRef): boolean {
  return model.protocol === 'responses'
}

/** Build a simulator model reference from an existing ServiceCat model config. */
export function refFromModel(input: {
  modelId: string
  provider: string
  model: string
  apiKeyPresent: boolean
}): SimulatorModelRef {
  return {
    modelId: input.modelId,
    provider: input.provider,
    model: input.model,
    protocol: modelProtocol(input.model, input.provider),
    apiKeyPresent: input.apiKeyPresent,
  }
}

export interface SimulatorInput {
  /** Explicitly configured simulator model (preferred over inheritance). */
  explicit?: SimulatorModelRef
  /** Agent model, inherited only after the protocol check passes. */
  inherited?: SimulatorModelRef
}

/**
 * Resolve which simulator to use.
 *
 * - No configured model -> deterministic scripted user (`no-model`).
 * - Model without an API key -> deterministic scripted user (`no-key`).
 * - Responses-only model inherited from the agent -> rejected
 *   (`responses-only-inherited`); an explicit chat-compatible override is
 *   required.
 * - Responses-only model configured explicitly -> rejected
 *   (`responses-only-explicit`).
 * - Unknown protocol -> rejected (`unknown-protocol`).
 */
export function resolveSimulatorModel(input: SimulatorInput): SimulatorResolution {
  const pick = (model: SimulatorModelRef, inherited: boolean): SimulatorResolution => {
    if (!model.apiKeyPresent) {
      return { mode: 'scripted', reason: 'no-key', modelId: model.modelId, inherited }
    }
    if (isResponsesOnly(model)) {
      return {
        mode: 'scripted',
        reason: inherited ? 'responses-only-inherited' : 'responses-only-explicit',
        modelId: model.modelId,
        inherited,
      }
    }
    if (model.protocol === 'unknown') {
      return { mode: 'scripted', reason: 'unknown-protocol', modelId: model.modelId, inherited }
    }
    return { mode: 'llm', model, inherited }
  }

  if (input.explicit) return pick(input.explicit, false)
  if (input.inherited) return pick(input.inherited, true)
  return { mode: 'scripted', reason: 'no-model', modelId: null, inherited: false }
}

/** The same turn contract used across the simulator seam. */
export interface UserSimulator {
  readonly name: string
  start(task: Task): void
  generateNextMessage(history: Message[]): Message | null
  stop(): void
}

/**
 * Deterministic scripted user. Replays a fixed list of customer replies in
 * order; an empty final script item is treated as the user hanging up.
 */
export class ScriptedUser implements UserSimulator {
  readonly name = 'scripted_deterministic_user'
  private readonly replies: string[]
  private cursor = 0

  constructor(replies: string[]) {
    this.replies = replies
  }

  start(_task: Task): void {
    this.cursor = 0
  }

  generateNextMessage(_history: Message[]): Message | null {
    if (this.cursor >= this.replies.length) return null
    const text = this.replies[this.cursor]
    this.cursor += 1
    if (text === '') return null
    return { role: 'user', content: text, tool_calls: null, tool_call_id: null }
  }

  stop(): void {
    this.cursor = 0
  }
}

/**
 * LLM user simulator seam. Mirrors the upstream `LLMUser` contract: it holds
 * the resolved simulator-side model and would call the gateway for the next
 * customer turn. It is NOT wired to any cloud model in the deterministic local
 * run; invoking it locally is an explicit boundary, not a silent fallback.
 */
export class LlmUserSimulator implements UserSimulator {
  readonly name = 'llm_user_simulator'
  readonly model: SimulatorModelRef

  constructor(model: SimulatorModelRef) {
    this.model = model
  }

  start(_task: Task): void {}

  generateNextMessage(_history: Message[]): Message | null {
    throw new Error(
      `LLM user simulator (model=${this.model.model}/${this.model.provider}) is not wired in the deterministic local adapter`,
    )
  }

  stop(): void {}
}

export interface SimulatorResult {
  simulator: UserSimulator
  resolution: SimulatorResolution
}

/**
 * Build the simulator for a run. A validated LLM model produces the
 * `LlmUserSimulator` seam; every rejected or unconfigured path falls back to
 * the deterministic `ScriptedUser`. The resolution diagnostics are returned
 * for the lineage/audit record.
 */
export function createSimulator(replies: string[], resolution: SimulatorResolution): SimulatorResult {
  if (resolution.mode === 'llm') {
    return { simulator: new LlmUserSimulator(resolution.model), resolution }
  }
  return { simulator: new ScriptedUser(replies), resolution }
}
