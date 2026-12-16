import type { Flow } from './shared.ts'

type Arc = Flow['edges'][number]

function reachable(edges: Arc[], start: string) {
  const nodes = new Set([start])
  for (const id of nodes) {
    for (const edge of edges) if (edge.source === id) nodes.add(edge.target)
  }
  return nodes
}

export function connectionError({ nodes, edges }: Pick<Flow, 'nodes' | 'edges'>, edge: Arc) {
  const source = nodes.find((n) => n.id === edge.source)
  const target = nodes.find((n) => n.id === edge.target)
  if (!source || !target) return '连线两端需要有效节点'
  if (target.type === 'trigger') return '不能连回触发节点'
  if (source.type === 'condition' && !edge.branch) return '请选择条件分支'
  if (
    edges.some((e) => e.source === edge.source && (source.type !== 'condition' || e.branch === edge.branch))
  )
    return '此出口已有连线，请先选中旧连线并移除'
  if (reachable(edges, edge.target).has(edge.source)) return '流程不能包含环路'
}

export function flowError(flow: Flow) {
  if (!flow.name.trim()) return '请填写流程名称'
  if (new Set(flow.nodes.map((n) => n.id)).size !== flow.nodes.length) return '节点标识重复'
  if (new Set(flow.edges.map((e) => e.id)).size !== flow.edges.length) return '连线标识重复'
  const starts = flow.nodes.filter((n) => n.type === 'trigger')
  if (!starts.length) return '请添加意图触发节点'
  if (new Set(starts.map((s) => s.value)).size !== starts.length) return '多个入口不能配置相同的触发意图'
  for (const node of flow.nodes) {
    if (!node.label.trim()) return '请为每个节点填写名称'
    if (['trigger', 'condition', 'reply'].includes(node.type) && !node.value.trim())
      return `请补全「${node.label}」的参数`
    if (node.type === 'wait' && (!/^\d+$/.test(node.value) || Number(node.value) > 30000))
      return '等待时长应为 0 到 30000 之间的整数'
  }
  const edges: Arc[] = []
  for (const edge of flow.edges) {
    const problem = connectionError({ nodes: flow.nodes, edges }, edge)
    if (problem) return problem
    edges.push(edge)
  }
  const visited = new Set(starts.flatMap((start) => [...reachable(edges, start.id)]))
  const detached = flow.nodes.find((n) => !visited.has(n.id))
  if (detached) return `「${detached.label}」尚未连入流程`
  for (const node of flow.nodes) {
    const outgoing = edges.filter((e) => e.source === node.id)
    if (node.type === 'condition' && outgoing.length !== 2) return `请连接「${node.label}」的两个分支`
    if (['trigger', 'approval', 'wait'].includes(node.type) && !outgoing.length)
      return `请为「${node.label}」连接后续操作`
  }
}
