// JSON-RPC is the supported binding. Never fall back to a second version
// after dispatch: a failed response does not imply the request was ignored.
export type A2AVersion = '1.0' | '0.3'
type Fields = Record<string, unknown>
function object(x: unknown): Fields | undefined {
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as Fields) : undefined
}
const list = (x: unknown) => (Array.isArray(x) ? x.map(object).filter((item) => item !== undefined) : [])
const version = (x: unknown): A2AVersion | undefined => {
  if (typeof x === 'string' && /^1\.0(?:\.\d+)?$/.test(x)) return '1.0'
  if (typeof x === 'string' && /^0\.3(?:\.\d+)?$/.test(x)) return '0.3'
}
export function agentCard(data: unknown) {
  const card = object(data)
  if (!card || typeof card.name !== 'string' || !card.name.trim()) throw new Error('A2A 服务卡片无效')
  const choices = list(card.supportedInterfaces)
  // Legacy cards advertise a top-level preferred transport plus alternatives.
  if (
    !card.supportedInterfaces &&
    (card.protocolVersion == null || version(card.protocolVersion) === '0.3')
  ) {
    choices.push({
      url: card.url,
      protocolBinding: card.preferredTransport ?? 'JSONRPC',
      protocolVersion: '0.3',
    })
    for (const item of list(card.additionalInterfaces))
      choices.push({ url: item.url, protocolBinding: item.transport, protocolVersion: '0.3' })
  }
  for (const item of choices) {
    const a2aVersion = version(item.protocolVersion)
    if (item.protocolBinding === 'JSONRPC' && a2aVersion && typeof item.url === 'string' && item.url.trim()) {
      return {
        name: card.name.trim(),
        description: typeof card.description === 'string' ? card.description : '',
        url: item.url,
        a2aVersion,
        skills: list(card.skills).flatMap((s) =>
          typeof s.name === 'string' ? [s.name] : typeof s.id === 'string' ? [s.id] : [],
        ),
      }
    }
  }
  throw new Error('未找到兼容的 A2A JSON-RPC 地址')
}

export function a2aRequest(version: A2AVersion, messageId: string, text: string) {
  const legacy = version === '0.3'
  return {
    jsonrpc: '2.0',
    id: 1,
    method: legacy ? 'message/send' : 'SendMessage',
    params: {
      message: legacy
        ? { kind: 'message', messageId, role: 'user', parts: [{ kind: 'text', text }] }
        : { messageId, role: 'ROLE_USER', parts: [{ text }] },
      configuration: legacy ? { blocking: true } : { returnImmediately: false },
    },
  }
}
function textOf(message?: Fields) {
  return list(message?.parts)
    .flatMap((p) => (typeof p.text === 'string' && (!p.kind || p.kind === 'text') ? [p.text] : []))
    .join('\n')
    .trim()
}
type Reply = { text: string; taskId?: string } | { error: string; uncertain: boolean }
export function a2aResponse(version: A2AVersion, raw: unknown): Reply {
  const rpc = object(raw)
  const invalid = { error: 'A2A 响应不匹配', uncertain: true }
  if (!rpc || rpc.jsonrpc !== '2.0' || rpc.id !== 1) return invalid
  if (rpc.error) return { error: 'A2A 调用失败', uncertain: false }
  const result = object(rpc.result)
  if (!result) return invalid
  const legacy = version === '0.3'
  const message = legacy ? (result.kind === 'message' ? result : undefined) : object(result.message)
  const task = legacy ? (result.kind === 'task' ? result : undefined) : object(result.task)
  if (Boolean(message) === Boolean(task)) return invalid
  const agent = (m: Fields) => m.role === (legacy ? 'agent' : 'ROLE_AGENT')
  const empty = { error: 'A2A 未返回可展示的文本', uncertain: true }
  if (message) {
    if (!agent(message)) return invalid
    const text = textOf(message)
    return text ? { text } : empty
  }
  if (!task || typeof task.id !== 'string' || !task.id) return invalid
  const status = object(task.status)
  if (!status || typeof status.state !== 'string') return invalid
  if (status.state !== (legacy ? 'completed' : 'TASK_STATE_COMPLETED')) {
    if (
      [
        'failed',
        'canceled',
        'rejected',
        'TASK_STATE_FAILED',
        'TASK_STATE_CANCELED',
        'TASK_STATE_REJECTED',
      ].includes(status.state)
    )
      return { error: 'A2A 任务未成功', uncertain: false }
    return { error: 'A2A 任务尚未完成，请核实后再操作', uncertain: true }
  }
  const notice = object(status.message)
  const text =
    list(task.artifacts).map(textOf).filter(Boolean).join('\n') ||
    (notice && agent(notice) && textOf(notice)) ||
    textOf(list(task.history).findLast(agent))
  return text ? { text, taskId: task.id } : empty
}
