/**
 * Agent seam for the half-duplex text loop.
 *
 * Upstream agents are `HalfDuplexParticipant` implementations that consume
 * the conversation history and return an assistant message, optionally with
 * tool calls, and signal stop. This adapter exposes the same contract. A real
 * LLM agent and the ServiceCat production agent are pluggable behind it; the
 * shipped deterministic agents are scripted stubs used to exercise and
 * validate the protocol without any model or cloud credential.
 */

import type { EnvironmentAdapter } from './env.ts'
import type { Message, Task, ToolCall } from './protocol.ts'

export interface AgentTurn {
  message: Message
  stop: boolean
}

export interface AdapterAgent {
  readonly name: string
  start(task: Task, env: EnvironmentAdapter): void
  nextTurn(history: Message[]): AgentTurn
  stop(): void
}

export interface ScriptedAgentStep {
  content?: string
  toolCalls?: ToolCall[]
  stop?: boolean
}

/** Deterministic scripted agent. Replays fixed turns, then stops. */
export class ScriptedAgent implements AdapterAgent {
  readonly name = 'scripted_deterministic_agent'
  private readonly steps: ScriptedAgentStep[]
  private cursor = 0

  constructor(steps: ScriptedAgentStep[]) {
    this.steps = steps
  }

  start(_task: Task, _env: EnvironmentAdapter): void {
    this.cursor = 0
  }

  nextTurn(_history: Message[]): AgentTurn {
    const step = this.steps[this.cursor]
    this.cursor += 1
    const toolCalls = step.toolCalls?.length ? step.toolCalls : null
    const message: Message = {
      role: 'assistant',
      content: step.content ?? null,
      tool_calls: toolCalls,
      tool_call_id: null,
    }
    return { message, stop: step.stop === true || this.cursor >= this.steps.length }
  }

  stop(): void {
    this.cursor = 0
  }
}
