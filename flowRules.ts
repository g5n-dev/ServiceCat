import type { Flow, Intent } from './shared.ts'

type Arc = Flow['edges'][number]
type Rules = readonly { type: string }[]
type Check = { field: string; value: string }
export type FlowTrace = {
  intentId: string
  replyPolicy?: 'receipt' | 'clarify' | 'handoff' | 'guard'
  replyNodeId?: string
  nodeIds: string[]
  edgeIds: string[]
  steps: string[]
  conditions: {
    nodeId: string
    expression: string
    branch: 'yes' | 'no'
    // Selected capabilities may raise the final risk after this branch.
    evaluatedRisk?: Intent['risk']
  }[]
  calls: { id: string; approval: boolean; waitMs: number }[]
  waitMs: number
}

const knownIntent = (type: string, rules?: Rules) =>
  type === 'unknown' || !!rules?.some((r) => r.type === type)

// A legacy dotted identifier names an intent even after its rule disappears.
// Never let a customer select that branch by quoting the identifier in prose.
export function parseCondition(input: string, rules?: Rules): Check | string {
  const source = input.trim()
  if (!source) return '请填写匹配条件'
  const eq = source.indexOf('=')
  if (eq < 0 && /^(?:intent|risk|text|orderId|address|shipping_status|order_time)\s*[<>!]/.test(source))
    return '条件字段无效'
  const field =
    eq >= 0
      ? source.slice(0, eq).trim()
      : knownIntent(source, rules) || /^[\w:-]+(?:\.[\w:-]+)+$/.test(source)
        ? 'intent'
        : 'text'
  const value = source.slice(eq + 1).trim()
  if (!value || value.startsWith('=')) return '请填写条件值'
  switch (field) {
    case 'intent':
      if (!/^[\w.:-]{1,128}$/.test(value)) return '意图标识无效'
      if (rules && !knownIntent(value, rules)) return '条件引用了不存在的意图'
      break
    case 'risk':
      if (!['low', 'medium', 'high'].includes(value)) return '风险等级应为 low、medium 或 high'
      break
    case 'shipping_status':
      if (value !== 'not_shipped' && value !== 'shipped') return '发货状态应为 shipped 或 not_shipped'
      break
    case 'order_time':
      if (value !== 'yesterday') return '订单时间应为 yesterday'
      break
    case 'address':
    case 'orderId':
    case 'text':
      break
    default:
      return '条件字段无效'
  }
  return { field, value }
}

export function conditionError(value: string, rules?: Rules) {
  const parsed = parseCondition(value, rules)
  return typeof parsed === 'string' ? parsed : undefined
}

export function conditionMatches({ field, value }: Check, intent: Intent, text: string) {
  if (field === 'text') return text.includes(value)
  if (field === 'intent') return intent.type === value
  if (field === 'risk') return intent.risk === value
  if (field === 'orderId') {
    const normalize = (input: string) => input.normalize('NFKC').trim().toUpperCase()
    return normalize(intent.entities[field] ?? '') === normalize(value)
  }
  return intent.entities[field] === value
}

function addEdge(outgoing: Map<string, Arc[]>, edge: Arc) {
  const list = outgoing.get(edge.source)
  if (list) list.push(edge)
  else outgoing.set(edge.source, [edge])
}

export function indexFlow({ nodes, edges }: Pick<Flow, 'nodes' | 'edges'>) {
  const byId = new Map<string, Flow['nodes'][number]>()
  for (const node of nodes) byId.set(node.id, node)
  const outgoing = new Map<string, Arc[]>()
  for (const edge of edges) addEdge(outgoing, edge)
  return { byId, outgoing }
}

function edgeError({ byId, outgoing }: ReturnType<typeof indexFlow>, edge: Arc) {
  const source = byId.get(edge.source)
  const target = byId.get(edge.target)
  if (!source || !target) return '连线两端需要有效节点'
  if (target.type === 'trigger') return '不能连回触发节点'
  if (source.type === 'condition' && !edge.branch) return '请选择条件分支'
  if (source.type !== 'condition' && edge.branch) return '只有条件节点可指定分支'
  if (outgoing.get(edge.source)?.some((e) => e.branch === edge.branch))
    return '此出口已有连线，请先选中旧连线并移除'
}

export function connectionError(flow: Pick<Flow, 'nodes' | 'edges'>, edge: Arc) {
  const graph = indexFlow(flow)
  const issue = edgeError(graph, edge)
  if (issue) return issue
  const reachable = new Set([edge.target])
  for (const id of reachable) {
    if (id === edge.source) return '流程不能包含环路'
    for (const arc of graph.outgoing.get(id) ?? []) reachable.add(arc.target)
  }
}

export function flowError(flow: Flow, rules?: Rules) {
  if (!flow.name.trim()) return '请填写流程名称'
  const graph = indexFlow({ nodes: flow.nodes, edges: [] })
  if (graph.byId.size !== flow.nodes.length) return '节点标识重复'
  if (new Set(flow.edges.map((e) => e.id)).size !== flow.edges.length) return '连线标识重复'
  const starts = flow.nodes.filter((n) => n.type === 'trigger')
  if (!starts.length) return '请添加意图触发节点'
  if (new Set(starts.map((s) => s.value.trim())).size !== starts.length)
    return '多个入口不能配置相同的触发意图'
  for (const node of flow.nodes) {
    if (!node.label.trim()) return '请为每个节点填写名称'
    if (['trigger', 'condition', 'reply', 'model', 'handoff'].includes(node.type) && !node.value.trim())
      return `请补全「${node.label}」的参数`
    if (
      node.type === 'trigger' &&
      rules &&
      node.value.trim() !== '*' &&
      !knownIntent(node.value.trim(), rules)
    )
      return '触发器引用了不存在的意图'
    if (node.type === 'condition') {
      const issue = conditionError(node.value, rules)
      if (issue) return issue
    }
    if (node.type === 'wait' && (!/^\d+$/.test(node.value) || Number(node.value) > 30000))
      return '等待时长应为 0 到 30000 之间的整数'
  }
  // Validate the complete graph in one topological pass. A non-trigger root
  // is detached, and an unvisited component with no such root is cyclic.
  const incoming = new Map<string, number>()
  for (const edge of flow.edges) {
    const problem = edgeError(graph, edge)
    if (problem) return problem
    addEdge(graph.outgoing, edge)
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1)
  }
  const detached = flow.nodes.find((n) => n.type !== 'trigger' && !incoming.has(n.id))
  if (detached) return `「${detached.label}」尚未连入流程`
  const queue = starts.map((n) => n.id)
  for (const id of queue) {
    for (const { target } of graph.outgoing.get(id) ?? []) {
      const left = incoming.get(target)! - 1
      incoming.set(target, left)
      if (!left) queue.push(target)
    }
  }
  if (queue.length !== flow.nodes.length) return '流程不能包含环路'
  for (const node of flow.nodes) {
    const count = graph.outgoing.get(node.id)?.length ?? 0
    if (node.type === 'condition' && count !== 2) return `请连接「${node.label}」的两个分支`
    if (['trigger', 'approval', 'wait'].includes(node.type) && !count)
      return `请为「${node.label}」连接后续操作`
  }
}
