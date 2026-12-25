import type { ModelConfig, ModelTool, ModelToolCall, ModelToolResult } from '../models.ts'
import { ModelError } from './modelError.ts'

const maxCalls = 8
const maxArguments = 16 * 1024
const validName = (name: unknown): name is string =>
  typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name)
const validId = (id: unknown): id is string => typeof id === 'string' && /^[!-~]{1,200}$/.test(id)

function invalid(): never {
  // Upstream payloads may contain customer data. Do not include an id, name,
  // JSON fragment or a parser exception in an error returned to the caller.
  throw new ModelError('模型工具调用无效或未获授权', 502)
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Transport validation only. The executor still validates against the live
// capability schema and permissions immediately before running the tool.
function checkTree(value: unknown, depth = 0) {
  if (depth > 16 || (typeof value === 'number' && !Number.isFinite(value))) invalid()
  if (!value || typeof value !== 'object') return
  for (const [key, field] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') invalid()
    checkTree(field, depth + 1)
  }
}

function checkedArgs(source: unknown) {
  const value: unknown = typeof source === 'string' ? JSON.parse(source) : source
  if (!object(value)) invalid()
  checkTree(value)
  if (Buffer.byteLength(typeof source === 'string' ? source : JSON.stringify(value)) > maxArguments) invalid()
  return value
}

type Protocol = ModelConfig['provider']
type ChatBody = { messages: unknown[]; tools?: unknown[] }

function appendRound(provider: Protocol, messages: unknown[], round: ModelToolResult[]) {
  if (provider === 'anthropic') {
    messages.push(
      {
        role: 'assistant',
        content: round.map(({ id, name, arguments: input }) => ({ type: 'tool_use', id, name, input })),
      },
      {
        role: 'user',
        content: round.map(({ id, content }) => ({ type: 'tool_result', tool_use_id: id, content })),
      },
    )
    return
  }
  const local = provider === 'ollama'
  messages.push({
    role: 'assistant',
    content: local ? '' : null,
    tool_calls: round.map(({ id, name, arguments: args }, index) =>
      local
        ? { function: { index, name, arguments: args } }
        : { id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
    ),
  })
  for (const { id, name, content } of round)
    messages.push(
      local ? { role: 'tool', tool_name: name, content } : { role: 'tool', tool_call_id: id, content },
    )
}

function prepare(provider: Protocol, body: ChatBody, tools: ModelTool[], rounds: ModelToolResult[][]) {
  if (!['anthropic', 'openai', 'ollama'].includes(provider) || tools.length > 32 || rounds.length > 8)
    throw new ModelError('工具协议不支持或超出调用上限')
  const names = new Set<string>()
  const ids = new Set<string>()
  if (tools.length) {
    body.tools = tools.map(({ name, description, parameters }) => {
      if (
        !validName(name) ||
        names.has(name) ||
        typeof description !== 'string' ||
        !object(parameters) ||
        parameters.type !== 'object'
      )
        throw new ModelError('模型工具定义无效或名称重复')
      names.add(name)
      return provider === 'anthropic'
        ? { name, description, input_schema: parameters }
        : { type: 'function', function: { name, description, parameters } }
    })
    if (Buffer.byteLength(JSON.stringify(body.tools)) > 128 * 1024) throw new ModelError('模型工具定义过长')
  }
  let budget = 256 * 1024
  for (const round of rounds) {
    if (!round.length || round.length > maxCalls) throw new ModelError('工具结果数量无效')
    for (const { id, name, arguments: args, content } of round) {
      if (!validId(id) || ids.has(id) || !validName(name) || !object(args) || typeof content !== 'string')
        throw new ModelError('工具结果无效')
      ids.add(id)
      checkedArgs(args)
      budget -= Buffer.byteLength(JSON.stringify({ id, name, arguments: args, content }))
      if (budget < 0) throw new ModelError('工具历史过长')
    }
    appendRound(provider, body.messages, round)
  }
  return { names, ids }
}

type Pending = { id: string; name: string; source: string; input?: unknown }

// Per-request bounded accumulator. Tool proposals never escape incrementally.
// A complete JSON prefix alone cannot authorize a tool on a truncated stream.
export function modelTools(
  provider: Protocol,
  body: ChatBody,
  tools: ModelTool[],
  rounds: ModelToolResult[][],
) {
  const { names, ids } = prepare(provider, body, tools, rounds)
  if (!tools.length) return
  const calls = new Map<number, Pending>()
  const open = new Set<number>()
  let stop: string | undefined
  let remaining = 4096

  function start(index: number, id: unknown, name: unknown, input?: unknown) {
    if (
      stop ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index > 63 ||
      calls.size >= maxCalls ||
      calls.has(index) ||
      !validId(id) ||
      ids.has(id) ||
      typeof name !== 'string' ||
      name.length > 64
    )
      invalid()
    ids.add(id)
    const call = { id, name, input, source: '' }
    calls.set(index, call)
    return call
  }
  function append(call: Pending, part: unknown) {
    if (--remaining < 0 || typeof part !== 'string' || call.source.length + part.length > maxArguments)
      invalid()
    call.source += part
  }

  function openai(frame: any) {
    if (frame.choices != null && (!Array.isArray(frame.choices) || frame.choices.length > 1)) invalid()
    const choice = frame.choices?.[0]
    if (!choice) return
    if ((choice.index != null && choice.index !== 0) || (choice.message && choice.delta)) invalid()
    const list = (choice.message ?? choice.delta)?.tool_calls
    if (list == null) return
    if (!Array.isArray(list) || list.length > maxCalls || stop) invalid()
    let indices = 0
    for (const [position, part] of list.entries()) {
      if (!object(part) || (part.type != null && part.type !== 'function') || !object(part.function))
        invalid()
      const index = choice.delta ? part.index : position
      if (typeof index !== 'number' || index >= maxCalls || indices & (1 << index)) invalid()
      indices |= 1 << index
      const call = calls.get(index) ?? start(index, part.id, '')
      if (part.id != null && part.id !== call.id) invalid()
      const { name, arguments: args } = part.function
      if (name != null) {
        if (typeof name !== 'string' || call.name.length + name.length > 64) invalid()
        call.name += name
      }
      if (args != null) append(call, args)
    }
  }

  function anthropic(frame: any) {
    if (Array.isArray(frame.content)) {
      for (const block of frame.content) {
        if (block?.type !== 'tool_use') continue
        if (!object(block.input)) invalid()
        start(calls.size, block.id, block.name, checkedArgs(block.input))
      }
      return
    }
    const { index, content_block: block, delta } = frame
    if (block?.type === 'tool_use') {
      if (frame.type !== 'content_block_start' || !object(block.input) || Object.keys(block.input).length)
        invalid()
      start(index, block.id, block.name, {})
      open.add(index)
    } else if (delta?.type === 'input_json_delta') {
      const call = calls.get(index)
      if (frame.type !== 'content_block_delta' || stop || !call || !open.has(index)) invalid()
      append(call, delta.partial_json)
    } else if (frame.type === 'content_block_stop') open.delete(index)
  }

  function ollama(frame: any) {
    const list = frame.message?.tool_calls
    if (list == null) return
    if (!Array.isArray(list) || list.length > maxCalls) invalid()
    for (const part of list) {
      const fn = part?.function
      if (!object(fn) || !object(fn.arguments) || (part.type != null && part.type !== 'function')) invalid()
      const id = part.id ?? 'local_' + rounds.length + '_' + calls.size
      start(calls.size, id, fn.name, checkedArgs(fn.arguments))
    }
  }

  function read(frame: any, reason: unknown) {
    if (provider === 'anthropic') anthropic(frame)
    else if (provider === 'ollama') ollama(frame)
    else openai(frame)
    if (reason) {
      if (stop || typeof reason !== 'string') invalid()
      stop = reason
    }
  }

  function finish() {
    const requested = stop === 'tool_calls' || stop === 'tool_use'
    if (!calls.size && !requested) return
    if (!calls.size || open.size) invalid()
    if (provider === 'openai' && stop !== 'tool_calls') invalid()
    if (provider === 'anthropic' && stop !== 'tool_use') invalid()
    if (provider === 'ollama' && stop && !['stop', 'tool_calls'].includes(stop)) invalid()
    return [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, call], position): ModelToolCall => {
        if ((provider === 'openai' && index !== position) || !names.has(call.name)) invalid()
        const args = call.source ? checkedArgs(call.source) : call.input
        if (!object(args)) invalid()
        return { id: call.id, name: call.name, arguments: args }
      })
  }
  return { read, finish }
}
