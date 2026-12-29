import { useSignalMotion } from './Preferences'
import { GraphZoom } from './GraphZoom'
import { navigateHash, useVisitState, visit } from './navigation'
import { useT } from './i18n'
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
} from 'react'
import {
  ReactFlow,
  Handle,
  Position,
  useNodesState,
  useEdgesState,
  MarkerType,
  Background,
  MiniMap,
  type Node,
  type Edge,
  type NodeProps,
  type Connection,
  type ReactFlowInstance,
} from '@xyflow/react'
import {
  ArrowRight,
  Bot,
  Cable,
  Clock,
  Copy,
  GitBranch,
  HandHelping,
  Maximize,
  MessageSquareText,
  Minimize,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
  Redo2,
  Save,
  Settings2,
  ShieldCheck,
  Trash2,
  Undo2,
  Workflow,
  X,
  Zap,
} from 'lucide-react'
import type { Flow, FlowNode, State } from '../shared.ts'
import { api, Modal, toast } from './ui'
import { Preview, Remove, Toggle, uid, useMutation, type StudioProps } from './StudioControls'
import { conditionError, connectionError, flowError, type FlowTrace } from '../flowRules'
import '@xyflow/react/dist/style.css'
import './studio.css'

type NodeKind = FlowNode['type']
type VisualNode = Node<Omit<FlowNode, 'id' | 'x' | 'y'>, 'operation'>
const kinds = {
  trigger: { title: '意图触发', icon: Zap, value: '*', hint: '指定匹配意图。未单独配置的意图走通用入口。' },
  condition: {
    title: '条件判断',
    icon: GitBranch,
    value: 'risk=high',
    hint: '用 intent=order.cancel 匹配意图，用 text=取消 查找关键词。shipping_status=shipped 或 shipping_status=not_shipped 匹配客户提出的发货条件，执行时再核实订单状态。',
  },
  capability: { title: '调用能力', icon: Cable, value: '', hint: '仅能调用已为智能体授权且启用的能力。' },
  model: { title: '对话模型', icon: Bot, value: '', hint: '使用当前智能体的模型，可追加本轮专属提示词。' },
  approval: {
    title: '人工审批',
    icon: ShieldCheck,
    value: '',
    hint: '后续能力必须经过人工审批，无需额外参数。',
  },
  wait: {
    title: '延迟执行',
    icon: Clock,
    value: '1000',
    hint: '推迟下一项能力调用，单位为毫秒，最多 30 秒。',
  },
  reply: {
    title: '回复用户',
    icon: MessageSquareText,
    value: '{{result}}',
    hint: '模板可用 {{text}}、{{orderId}}、{{intent}}、{{result}}。',
  },
  handoff: {
    title: '转接人工',
    icon: HandHelping,
    value: '已转接人工客服。',
    hint: '填写转交给人工客服时的通知。',
  },
} satisfies Record<NodeKind, { title: string; icon: typeof Zap; value: string; hint: string }>

function node(type: NodeKind, x: number, y: number): FlowNode {
  return { id: uid('node'), type, x, y, label: kinds[type].title, value: kinds[type].value }
}
function emptyFlow(): Flow {
  const start = node('trigger', 40, 160)
  return { id: uid('flow'), name: '新流程', enabled: false, nodes: [start], edges: [] }
}

// On phones the same graph reads from top to bottom. Keep storage coordinates in desktop space.
// Node width is roughly twice node height, so the axis transform is its own inverse.
const Vertical = createContext(false)
function position({ x, y }: { x: number; y: number }, vertical: boolean) {
  return vertical ? { x: y * 2, y: x / 2 } : { x, y }
}
function visual(n: FlowNode, vertical = false): VisualNode {
  const { id, x, y, ...data } = n
  return { id, type: 'operation', position: position({ x, y }, vertical), data }
}
function visualEdge(edge: Flow['edges'][number]): Edge {
  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.branch,
    markerEnd: { type: MarkerType.ArrowClosed, height: 16, width: 16, color: 'var(--graph-edge)' },
    interactionWidth: 28,
  }
}
function materialize(info: Flow, nodes: VisualNode[], edges: Edge[], vertical = false): Flow {
  return {
    id: info.id,
    name: info.name,
    enabled: info.enabled,
    nodes: nodes.map((n) => {
      const { x, y } = position(n.position, vertical)
      return { id: n.id, x: Math.round(x), y: Math.round(y), ...n.data }
    }),
    edges: edges.map(({ id, source, target, sourceHandle }) => ({
      id,
      source,
      target,
      branch: sourceHandle === 'yes' || sourceHandle === 'no' ? sourceHandle : undefined,
    })),
  }
}
function serialize(flow: Flow) {
  return JSON.stringify(
    materialize(
      flow,
      flow.nodes.map((n) => visual(n)),
      flow.edges.map(visualEdge),
    ),
  )
}

function Operation({ data, selected }: NodeProps<VisualNode>) {
  const tr = useT()

  const vertical = useContext(Vertical)
  const source = vertical ? Position.Bottom : Position.Right
  const { icon: Icon, title } = kinds[data.type]
  const detail =
    data.type === 'wait'
      ? data.value + ' ms'
      : data.type === 'trigger' && data.value === '*'
        ? tr('所有意图')
        : data.value ||
          tr(data.type === 'capability' ? '按意图匹配' : data.type === 'approval' ? '等待操作员确认' : title)
  return (
    <div className={'st-node st-n-' + data.type + (selected ? ' is-selected' : '')}>
      {data.type !== 'trigger' && <Handle type="target" position={vertical ? Position.Top : Position.Left} />}
      <span className="st-identity">
        <span className="st-icon">
          <Icon size={18} />
        </span>
        <b>{data.label === title || !data.label ? tr(title) : data.label}</b>
      </span>
      <code title={detail}>{detail}</code>
      {data.type === 'condition' ? (
        <>
          <span className="st-yes">{tr('是')}</span>
          <Handle
            id="yes"
            type="source"
            position={source}
            style={vertical ? { left: '28%' } : { top: '28%' }}
          />
          <span className="st-no">{tr('否')}</span>
          <Handle
            id="no"
            type="source"
            position={source}
            style={vertical ? { left: '72%' } : { top: '72%' }}
          />
        </>
      ) : (
        <Handle type="source" position={source} />
      )}
    </div>
  )
}
const nodeTypes = { operation: Operation }
type Tool = { type: 'node' | 'edge'; id: string; fromPreview?: boolean } | { type: 'debug' | 'info' }

type FlowDraft = {
  preview?: { flowId: string; text: string; agent: string }
  flow?: Flow
  base?: string
  saving?: symbol
  onSaved?: (latest: Flow, base: string) => void
}

// Keep this stable. React Flow also writes the prop to the store that
// tracks queued viewport changes. A new object per zoom frame can replace
// the requested node with an all-nodes fit.
const fullView = { maxZoom: 1.05, padding: 26 }

export function FlowStudio({ state, id, go }: StudioProps) {
  const tr = useT()

  const entryKey = visit()?.key
  const [draft] = useVisitState<FlowDraft>('flow.snapshot', () => ({}))
  const [info, setInfo] = useState<Flow>(
    () => draft.flow || state.flows.find((f) => f.id === id) || state.flows[0] || emptyFlow(),
  )
  const [vertical, setVertical] = useState(() => window.innerWidth <= 620)
  const [nodes, setNodes, changeNodes] = useNodesState(info.nodes.map((n) => visual(n, vertical)))
  const [edges, setEdges, changeEdges] = useEdgesState(info.edges.map(visualEdge))
  const flow = materialize(info, nodes, edges, vertical)
  const [base, setBase] = useState(
    () => draft.base ?? (state.flows.some((f) => f.id === info.id) ? serialize(info) : ''),
  )
  const [pending, setPending] = useState<Flow>()
  const [tool, setTool] = useVisitState<Tool | undefined>('flow.inspector', undefined)
  const [visited, setVisited] = useState<FlowTrace>()
  const [prev, setPrev] = useVisitState<Flow[]>('flow.prev', [])
  const [next, setNext] = useVisitState<Flow[]>('flow.next', [])
  const [full, setFull] = useState(false)
  const [palette, setPalette] = useState(() => window.innerWidth > 800)
  const [zoom, setZoom] = useState(100)
  const canvas = useRef<HTMLDivElement>(null)
  const viewportKey = flow.id + '/' + String(vertical)
  const [ready, setReady] = useState<{ key: string; api: ReactFlowInstance<VisualNode, Edge> }>()
  const instance = ready?.key === viewportKey ? ready.api : undefined
  const motion = useSignalMotion()
  const moveCamera = useRef(motion)
  useLayoutEffect(() => {
    moveCamera.current = motion
  }, [motion])
  const { busy, run, alert, setError, isCurrent } = useMutation()
  const active = tool?.type === 'node' ? flow.nodes.find((n) => n.id === tool.id) : undefined
  const link = tool?.type === 'edge' ? flow.edges.find((e) => e.id === tool.id) : undefined
  const exists = state.flows.some((f) => f.id === flow.id)
  const dirty = base !== JSON.stringify(flow)
  const bound = state.agents.filter((a) => a.flowId === info.id)
  const preview = draft.preview?.flowId === flow.id ? draft.preview : undefined

  useLayoutEffect(() => {
    draft.flow = flow
    draft.base = base
  }, [flow, base, draft])
  // A back navigation can remount this visit before its save request finishes.
  useLayoutEffect(() => {
    draft.onSaved = (latest, base) => {
      setInfo(latest)
      setBase(base)
    }
    return () => {
      delete draft.onSaved
    }
  }, [draft])
  function remember() {
    setPrev((stack) => [...stack.slice(-49), flow])
    setNext([])
    setError('')
  }
  function load(snapshot: Flow) {
    setInfo(snapshot)
    setNodes(snapshot.nodes.map((n) => visual(n, vertical)))
    setEdges(snapshot.edges.map(visualEdge))
    setTool(undefined)
    setError('')
  }
  function switchTo(snapshot: Flow | undefined, force = false) {
    if (!snapshot) return
    if (dirty && !force) {
      setPending(snapshot)
      return
    }
    setPending(undefined)
    if (snapshot.id !== info.id && state.flows.some((f) => f.id === snapshot.id)) {
      go('flow', snapshot.id)
      return
    }
    load(snapshot)
    const saved = state.flows.some((f) => f.id === snapshot.id)
    setBase(saved ? serialize(snapshot) : '')
    setPrev([])
    setNext([])
    if (!saved) setTool({ type: 'info' })
  }
  function undo() {
    if (!prev.length) return
    setNext([flow, ...next])
    setPrev(prev.slice(0, -1))
    load(prev.at(-1)!)
  }
  function redo() {
    if (!next.length) return
    setNext(next.slice(1))
    setPrev([...prev, flow])
    load(next[0])
  }
  function save() {
    if (busy || !dirty) return
    run(async () => {
      const problem = flowError(flow, state.rules)
      if (problem) throw Error(problem)
      const snapshot = state.flows.find((f) => f.id === flow.id)
      if (snapshot && serialize(snapshot) !== base && !confirm(tr('远端流程已经更新。继续覆盖吗？'))) return
      const cleaned = { ...flow, name: flow.name.trim() }
      const saving = (draft.saving = Symbol())
      await api('/flows', cleaned)
      if (draft.saving !== saving || draft.flow?.id !== cleaned.id) return
      // Replacing the hash remounts the editor before batched React updates commit.
      // Persist the submitted baseline first, keeping any edits made during the request.
      draft.base = serialize(cleaned)
      if (draft.flow.name === flow.name) draft.flow = { ...draft.flow, name: cleaned.name }
      draft.onSaved?.(draft.flow, draft.base)
      if (id !== cleaned.id && visit()?.key === entryKey)
        navigateHash('flow/' + encodeURIComponent(cleaned.id), true)
      toast(bound.length ? '流程已保存' : '流程已保存，可在智能体配置中绑定')
    })
  }
  function fit() {
    void instance?.fitView({ ...fullView, duration: moveCamera.current ? 240 : 0 })
  }
  const hasInspector = !!tool
  const debugging = tool?.type === 'debug'
  const showing = palette && !debugging
  const pathNodes = debugging && visited ? new Set(visited.nodeIds) : undefined
  const pathEdges = debugging && visited ? new Set(visited.edgeIds) : undefined
  const visibleNodes = pathNodes
    ? nodes.map((n) => ({ ...n, className: pathNodes.has(n.id) ? 'st-visited' : 'st-omitted' }))
    : nodes
  // Both exits of a condition can point at the same node.
  const visibleEdges = pathEdges
    ? edges.map((e) =>
        pathEdges.has(e.id)
          ? { ...e, animated: motion, className: 'st-visited' }
          : { ...e, className: 'st-omitted' },
      )
    : edges
  const focusNode = tool?.type === 'node' && tool.fromPreview ? tool.id : undefined
  useEffect(() => {
    const surface = canvas.current
    if (!instance || !surface) return
    if (!focusNode) {
      const frame = requestAnimationFrame(fit)
      return () => cancelAnimationFrame(frame)
    }
    let frame = 0
    let attempts = 0
    // Target this exact instance, including after the vertical layout
    // remounts it. Resize the camera only on navigation or layout changes,
    // leaving the user's subsequent pan and zoom alone.
    const locate = () => {
      const target = instance.getNode(focusNode)
      const { width: w, height: h } = target?.measured ?? {}
      const width = surface.clientWidth,
        height = surface.clientHeight
      if (!width || !height) return
      if (!target || !w || !h) {
        if (attempts++ < 120) frame = requestAnimationFrame(locate)
        return
      }
      const zoom = Math.max(0.15, Math.min(fullView.maxZoom, (width - 32) / w, (height - 32) / h))
      void instance.setViewport(
        {
          x: width / 2 - (target.position.x + w / 2) * zoom,
          y: height / 2 - (target.position.y + h / 2) * zoom,
          zoom,
        },
        { duration: moveCamera.current ? 240 : 0, interpolate: 'linear' },
      )
    }
    const observe = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      attempts = 0
      frame = requestAnimationFrame(locate)
    })
    observe.observe(surface)
    return () => {
      observe.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [instance, hasInspector, debugging, showing, full, focusNode])
  function select(id: string, fromPreview = false) {
    setTool({ type: 'node', id, fromPreview })
    setNodes((list) => list.map((n) => ({ ...n, selected: n.id === id })))
    setEdges((list) => list.map((e) => ({ ...e, selected: false })))
  }
  function append(type: NodeKind, x?: number, y?: number) {
    const direct = x === undefined
    const available = (n: FlowNode) =>
      flow.edges.filter((e) => e.source === n.id).length < (n.type === 'condition' ? 2 : 1)
    const from =
      direct && type !== 'trigger'
        ? active && available(active)
          ? active
          : flow.nodes.findLast(available)
        : undefined
    const branch =
      from?.type === 'condition'
        ? flow.edges.some((e) => e.source === from.id && e.branch === 'yes')
          ? 'no'
          : 'yes'
        : undefined
    const added = node(
      type,
      x ?? (from ? from.x + 260 : 40),
      y ??
        (from
          ? from.y + (branch ? (branch === 'yes' ? -100 : 100) : 0)
          : Math.max(0, ...flow.nodes.map((n) => n.y)) + 140),
    )
    if (direct)
      while (flow.nodes.some((n) => Math.abs(n.x - added.x) < 200 && Math.abs(n.y - added.y) < 95))
        added.y += 115
    remember()
    setNodes((list) => [...list, visual(added, vertical)])
    if (from)
      setEdges((list) => [
        ...list,
        visualEdge({ id: uid('edge'), source: from.id, target: added.id, branch }),
      ])
    select(added.id)
    requestAnimationFrame(fit)
    if (window.innerWidth < 850) setPalette(false)
  }
  function connect(c: Connection) {
    const branch = c.sourceHandle === 'yes' || c.sourceHandle === 'no' ? c.sourceHandle : undefined
    const edge = { id: uid('edge'), source: c.source, target: c.target, branch } as Flow['edges'][number]
    const issue = connectionError(flow, edge)
    if (issue) return toast(issue, true)
    remember()
    setEdges((list) => [...list, visualEdge(edge)])
  }
  function removeSelection() {
    if (!active && !link) return
    remember()
    setNodes((items) => items.filter((n) => n.id !== active?.id))
    setEdges((items) =>
      items.filter((e) => e.id !== link?.id && e.target !== active?.id && e.source !== active?.id),
    )
    setTool(undefined)
  }
  function onDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault()
    const type = e.dataTransfer.getData('application/servicecat') as NodeKind
    if (!Object.hasOwn(kinds, type) || !instance) return
    const loc = instance.screenToFlowPosition({ x: e.clientX, y: e.clientY })
    const { x, y } = position({ x: loc.x - 90, y: loc.y - 40 }, vertical)
    append(type, x, y)
  }
  useEffect(() => {
    const media = window.matchMedia('(max-width:620px)')
    const rotate = () => {
      setVertical(media.matches)
      setNodes((items) => items.map((n) => ({ ...n, position: position(n.position, true) })))
      setPalette(!media.matches)
    }
    media.addEventListener('change', rotate)
    return () => media.removeEventListener('change', rotate)
  }, [setNodes])
  useEffect(() => {
    function key(e: KeyboardEvent) {
      const input =
        e.target instanceof HTMLElement && e.target.matches('input,textarea,select,[contenteditable]')
      if (pending || document.querySelector('dialog[open]') || e.isComposing) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        save()
      }
      if (input) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        e.shiftKey ? redo() : undo()
      }
      if (['Delete', 'Backspace'].includes(e.key) && (active || link)) {
        e.preventDefault()
        removeSelection()
      }
      if (e.key === 'Escape') tool ? setTool(undefined) : setFull(false)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  return (
    <section className={'st st-flow' + (full ? ' st-full' : '')}>
      <header>
        <div className="st-actions">
          <button
            className="icon-btn"
            aria-label={tr('切换节点库')}
            title={tr('切换节点库')}
            onClick={() => {
              if (tool?.type === 'debug') setTool(undefined)
              setPalette(!showing)
            }}
          >
            {showing ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}
          </button>
          <select
            aria-label={tr('当前流程')}
            value={flow.id}
            onChange={(e) => {
              // The list can shrink over SSE while the dropdown is open. A
              // target that has already been deleted must not reach switchTo.
              const target = state.flows.find((f) => f.id === e.target.value)
              if (!target) return
              switchTo(target)
            }}
          >
            {!exists && <option value={flow.id}>{flow.name}</option>}
            {state.flows.map((f) => (
              <option key={f.id} value={f.id}>
                {f.id === flow.id ? flow.name : f.name}
              </option>
            ))}
          </select>
          <button
            className="icon-btn"
            aria-label={tr('流程设置')}
            title={tr('流程设置')}
            onClick={() => setTool({ type: 'info' })}
          >
            <Settings2 size={16} />
          </button>
          <button
            className="icon-btn"
            aria-label={tr('新建流程')}
            title={tr('新建流程')}
            onClick={() => switchTo(emptyFlow())}
          >
            <Plus size={17} />
          </button>
          <span className={'tag ' + (dirty ? 'orange' : flow.enabled ? 'green' : '')}>
            {dirty ? tr('未保存') : flow.enabled ? tr('已启用') : tr('已停用')}
          </span>
        </div>
        <div className="st-actions">
          <button
            className="icon-btn"
            aria-label={tr('撤销')}
            title={tr('撤销')}
            disabled={!prev.length}
            onClick={undo}
          >
            <Undo2 size={17} />
          </button>
          <button
            className="icon-btn"
            aria-label={tr('重做')}
            title={tr('重做')}
            disabled={!next.length}
            onClick={redo}
          >
            <Redo2 size={17} />
          </button>
          <button
            className="icon-btn"
            aria-label={full ? tr('退出全屏') : tr('全屏画布')}
            title={tr('全屏画布')}
            onClick={() => {
              setFull(!full)
            }}
          >
            {full ? <Minimize size={16} /> : <Maximize size={16} />}
          </button>
          <button className="btn" onClick={() => setTool({ type: 'debug' })}>
            <Play size={14} />
            {tr('调试')}
          </button>
          <button className="btn primary" disabled={busy || !dirty} onClick={save}>
            <Save size={14} />
            {tr('保存流程')}
          </button>
        </div>
      </header>
      {alert}
      <div className={'st-canvas-wrap' + (debugging ? ' st-debug' : '')}>
        {showing && (
          <aside className="st-palette">
            <h3>{tr('节点库')}</h3>
            <p className="st-muted">{tr('点击追加或拖入画布')}</p>
            {(Object.keys(kinds) as NodeKind[]).map((type) => {
              const { title, icon: Icon } = kinds[type]
              return (
                <button
                  key={type}
                  draggable
                  className={'st-n-' + type}
                  onClick={() => append(type)}
                  onDragStart={(e) => {
                    e.dataTransfer.setData('application/servicecat', type)
                    e.dataTransfer.effectAllowed = 'copy'
                  }}
                >
                  <span className="st-icon">
                    <Icon size={16} />
                  </span>
                  {tr(title)}
                  <Plus size={13} />
                </button>
              )
            })}
          </aside>
        )}
        <div
          className="st-canvas"
          ref={canvas}
          onDragOver={(e) => {
            e.preventDefault()
            e.dataTransfer.dropEffect = 'copy'
          }}
          onDrop={onDrop}
        >
          <Vertical.Provider value={vertical}>
            <ReactFlow
              key={viewportKey}
              nodes={visibleNodes}
              edges={visibleEdges}
              nodeTypes={nodeTypes}
              fitView={!focusNode}
              fitViewOptions={fullView}
              minZoom={0.15}
              maxZoom={2.2}
              deleteKeyCode={null}
              nodesDraggable
              snapToGrid
              snapGrid={[8, 8]}
              onNodesChange={changeNodes}
              onEdgesChange={changeEdges}
              onNodeDragStart={remember}
              onConnect={connect}
              onNodeClick={(_, n) => setTool({ type: 'node', id: n.id })}
              onPaneClick={() => setTool(undefined)}
              onEdgeClick={(_, e) => setTool({ type: 'edge', id: e.id })}
              onInit={(i) => {
                setReady({ key: viewportKey, api: i })
                setZoom(Math.round(i.getZoom() * 100))
              }}
              onMove={(_, v) => setZoom(Math.round(v.zoom * 100))}
            >
              <Background gap={18} size={1} color="var(--graph-dot)" />
              <MiniMap
                pannable
                zoomable
                nodeColor="var(--accent)"
                maskColor="color-mix(in srgb, var(--bg) 76%, transparent)"
                style={{ width: 142, height: 87, bottom: 13, background: 'var(--panel)' }}
              />
            </ReactFlow>
          </Vertical.Provider>
          <GraphZoom
            className="st-zoom"
            value={zoom}
            zoomOut={() => instance?.zoomOut()}
            zoomIn={() => instance?.zoomIn()}
            reset={() => instance?.zoomTo(1)}
            fit={fit}
          />
          <span className="st-canvas-caption">
            {nodes.length} {tr('个节点 ·')} {edges.length} {tr('条连线')}
          </span>
        </div>
        {!!tool && (
          <aside className="st-inspector">
            <button
              className="icon-btn st-inspector-close"
              aria-label={tr('关闭面板')}
              onClick={() => setTool(undefined)}
            >
              <X size={16} />
            </button>
            {active && (
              <NodeSettings
                state={state}
                node={active}
                fromPreview={tool.type === 'node' && !!tool.fromPreview}
                remember={remember}
                onRemove={removeSelection}
                onChange={(patch) =>
                  setNodes((list) =>
                    list.map((n) => (n.id === active.id ? { ...n, data: { ...n.data, ...patch } } : n)),
                  )
                }
              />
            )}
            {link && (
              <div className="st-stack">
                <h3>
                  <Cable size={16} />
                  {tr('连线设置')}
                </h3>
                <div className="st-actions">
                  {flow.nodes.find((n) => n.id === link.source)?.label}
                  <ArrowRight size={15} />
                  {flow.nodes.find((n) => n.id === link.target)?.label}
                </div>
                {link.branch && (
                  <span className="st-muted">
                    {tr('条件')}
                    {link.branch === 'yes' ? tr('成立') : tr('不成立')}
                    {tr('时进入此分支。')}
                  </span>
                )}
                <button className="btn danger" onClick={removeSelection}>
                  <Trash2 size={15} />
                  {tr('移除连线')}
                </button>
              </div>
            )}
            {tool.type === 'debug' && (
              <Preview
                state={state}
                flow={flow}
                initialText={preview?.text}
                initialAgent={
                  state.agents.find((a) => a.id === preview?.agent && a.enabled)?.id ??
                  bound.find((a) => a.enabled)?.id
                }
                onInput={(text, agent) => {
                  draft.preview = { flowId: flow.id, text, agent }
                }}
                onPath={setVisited}
                onLocate={(id) => select(id, true)}
              />
            )}
            {tool.type === 'info' && (
              <div className="st-stack">
                <h3>
                  <Workflow size={17} />
                  {tr('流程设置')}
                </h3>
                <label className="field">
                  {tr('流程名称')}
                  <input
                    value={info.name}
                    onFocus={remember}
                    onChange={(e) => setInfo({ ...info, name: e.target.value })}
                  />
                </label>
                <Toggle
                  checked={info.enabled}
                  onChange={(enabled) => {
                    remember()
                    setInfo({ ...info, enabled })
                  }}
                >
                  {tr('启用流程')}
                </Toggle>
                <p className="st-muted">
                  {bound.length
                    ? tr('已绑定 · ') + bound.map((a) => a.name).join('、')
                    : tr('保存并启用后，可到智能体配置中绑定流程。')}
                </p>
                <button
                  className="btn"
                  onClick={() => {
                    go('agents', bound[0]?.id)
                  }}
                >
                  <Bot size={15} />
                  {tr('智能体配置')}
                </button>
                <button
                  className="btn"
                  onClick={() =>
                    switchTo({ ...flow, id: uid('flow'), enabled: false, name: flow.name + ' 副本' })
                  }
                >
                  <Copy size={15} />
                  {tr('复制流程')}
                </button>
                {exists && (
                  <Remove
                    name={flow.name}
                    path={'/flows/' + encodeURIComponent(flow.id)}
                    ownerIsCurrent={() => isCurrent() && draft.flow?.id === flow.id}
                    onClose={() => switchTo(state.flows.find((f) => f.id !== flow.id) || emptyFlow(), true)}
                  />
                )}
              </div>
            )}
          </aside>
        )}
      </div>
      {pending && (
        <Modal title={tr('切换流程')} onClose={() => setPending(undefined)} width={400}>
          <div className="st st-form">
            <p>{tr('当前流程有未保存的修改，是否放弃并继续？')}</p>
            <footer className="st-submit">
              <button className="btn" onClick={() => setPending(undefined)}>
                {tr('取消')}
              </button>
              <button className="btn danger" onClick={() => switchTo(pending, true)}>
                {tr('放弃修改')}
              </button>
            </footer>
          </div>
        </Modal>
      )}
    </section>
  )
}

function NodeSettings({
  node,
  fromPreview,
  state,
  remember,
  onChange,
  onRemove,
}: {
  node: FlowNode
  fromPreview: boolean
  state: State
  remember: () => void
  onChange: (patch: Partial<VisualNode['data']>) => void
  onRemove: () => void
}) {
  const tr = useT()

  const { icon: Icon, title, hint } = kinds[node.type]
  const field = useRef<HTMLTextAreaElement>(null)
  const editing = useRef(false)
  useLayoutEffect(() => {
    if (fromPreview) field.current?.focus()
  }, [fromPreview, node.id])
  const issue = node.type === 'condition' && conditionError(node.value, state.rules)
  const input = {
    value: node.value,
    onFocus: remember,
    onChange: (e: { target: { value: string } }) => onChange({ value: e.target.value }),
  }
  return (
    <div className="st-stack" key={node.id}>
      <h3>
        <Icon size={17} />
        {tr(title)}
      </h3>
      <label className="field">
        {tr('节点名称')}
        <input value={node.label} onFocus={remember} onChange={(e) => onChange({ label: e.target.value })} />
      </label>
      {node.type === 'trigger' ? (
        <label className="field">
          {tr('触发意图')}
          <select {...input}>
            <option value="*">{tr('所有意图')}</option>
            <option value="unknown">{tr('未识别意图')}</option>
            {state.rules.map((r) => (
              <option key={r.id} value={r.type}>
                {r.name} · {r.type}
              </option>
            ))}
          </select>
        </label>
      ) : node.type === 'capability' ? (
        <label className="field">
          {tr('选择能力')}
          <select {...input}>
            <option value="">{tr('按意图匹配')}</option>
            {state.capabilities.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.enabled ? '' : tr('（已停用）')}
              </option>
            ))}
          </select>
        </label>
      ) : node.type === 'wait' ? (
        <label className="field">
          {tr('等待时长（毫秒）')}
          <input type="number" min="0" max="30000" {...input} />
        </label>
      ) : node.type === 'approval' ? null : (
        <label className="field">
          {node.type === 'reply'
            ? tr('回复模板')
            : node.type === 'model'
              ? tr('附加提示词')
              : node.type === 'handoff'
                ? tr('转接说明')
                : tr('匹配条件')}
          <textarea
            rows={4}
            aria-invalid={issue ? true : undefined}
            aria-describedby={issue ? 'st-condition-issue' : 'st-node-hint'}
            ref={field}
            {...input}
            onFocus={() => {
              editing.current = false
            }}
            onChange={(event) => {
              // Focusing a node from a trace is navigation, not a draft edit.
              if (!editing.current) remember()
              editing.current = true
              input.onChange(event)
            }}
          />
        </label>
      )}
      {issue && (
        <div id="st-condition-issue" role="alert" className="st-error">
          {tr(issue)}
        </div>
      )}
      <section className="st-note" id="st-node-hint">
        {tr(
          fromPreview && node.type === 'reply'
            ? '订单回复可直接填写 {{result}}。请先连接订单能力，避免预先承诺办理结果。'
            : hint,
        )}
      </section>
      <button className="btn danger" onClick={onRemove}>
        <Trash2 size={15} />
        {tr('删除节点')}
      </button>
    </div>
  )
}
