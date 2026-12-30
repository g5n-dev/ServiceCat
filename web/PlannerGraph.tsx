import { useId, useLayoutEffect, useRef, useState } from 'react'
import {
  BrainCircuit,
  Check,
  CheckCheck,
  Clock3,
  CornerUpLeft,
  Flag,
  Gauge,
  GitBranch,
  Layers3,
  MessageSquareText,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
  Wrench,
  type LucideIcon,
} from 'lucide-react'
import {
  plannerChannels,
  plannerNodes,
  plannerReasons,
  workerNames,
  type PlannerNode,
  type PlannerStep,
  type PlanningAgent,
  type PlanningTrace,
} from '../planning'
import { useT } from './i18n'
import { GraphZoom } from './GraphZoom'
import type { State } from '../shared'

export const nodeKeys = Object.keys(plannerNodes) as PlannerNode[]
export const nodeIcons: Record<PlannerNode, LucideIcon> = {
  goal: Flag,
  decompose: Layers3,
  strategy: GitBranch,
  execute: Wrench,
  evaluate: ShieldCheck,
  replan: RefreshCw,
  merge: MessageSquareText,
}
export const phaseLabels = {
  running: '运行中',
  done: '已完成',
  warning: '需关注',
  blocked: '已停止',
  cancelled: '已中断',
}
export function stepLabel(step: PlannerStep) {
  return step.node === 'execute' && step.reads?.[0]
    ? workerNames[step.reads[0].tool]
    : plannerNodes[step.node]
}
export function nodeSummary(
  profile: PlanningAgent,
  state: State,
  node: PlannerNode,
  tr: ReturnType<typeof useT>,
) {
  const model = (id: string) => state.models.find((m) => m.id === id)?.name || tr('模型已移除')
  switch (node) {
    case 'goal':
      return tr(plannerChannels[profile.channel])
    case 'decompose':
      return profile.modelId ? model(profile.modelId) : tr('本地规则')
    case 'strategy':
      return profile.strategy === 'priority' ? tr('按优先级') : 'MCTS × ' + profile.iterations
    case 'execute':
      return tr('只读工具') + ' × ' + profile.tools.length + ' · ' + tr('并行') + ' ' + profile.parallel
    case 'evaluate':
      return profile.reviewerId
        ? model(profile.reviewerId)
        : tr(profile.verification === 'crosscheck' ? '交叉核验' : '校验回执')
    case 'replan':
      return profile.replans ? tr('最多重规划') + ' × ' + profile.replans : tr('已关闭')
    case 'merge':
      return tr(profile.format === 'sources' ? '标注来源' : '精简回复')
  }
}

// The feedback edge has its own outer lane. Two-column mode preserves the
// direction and ports without scaling text below the workspace font size.
function mapLayout(width: number) {
  const narrow = width < 573
  const padding = narrow ? 10 : 22
  const right = narrow ? 24 : 36
  const gap = narrow ? 22 : Math.min(60, Math.max(28, 0.05 * width))
  const h = narrow ? 94 : 98
  const vertical = narrow ? 30 : 44
  const w = (width - padding - right - gap * (narrow ? 1 : 2)) / (narrow ? 2 : 3)
  const box = (x: number, y: number) => ({ x: padding + x * (w + gap), y: 20 + y * (h + vertical), w, h })
  const boxes = narrow
    ? {
        goal: box(0, 0),
        decompose: box(1, 0),
        strategy: box(1, 1),
        execute: box(0, 1),
        evaluate: box(0, 2),
        replan: box(1, 2),
        merge: box(0, 3),
      }
    : {
        goal: box(0, 0),
        decompose: box(1, 0),
        strategy: box(2, 0),
        execute: box(2, 1),
        evaluate: box(1, 1),
        replan: box(1, 2),
        merge: box(0, 1),
      }
  const edges: { a: PlannerNode; b: PlannerNode; d: string }[] = []
  function add(a: PlannerNode, b: PlannerNode, d?: string) {
    const p = boxes[a],
      q = boxes[b]
    edges.push({
      a,
      b,
      d:
        d ??
        (p.x === q.x
          ? `M${p.x + w / 2} ${p.y + h} V${q.y - 3}`
          : p.x < q.x
            ? `M${p.x + w} ${p.y + h / 2} H${q.x - 3}`
            : `M${p.x} ${p.y + h / 2} H${q.x + w + 3}`),
    })
  }
  add('goal', 'decompose')
  add('decompose', 'strategy')
  add('strategy', 'execute')
  add('execute', 'evaluate')
  add('evaluate', 'merge')
  add('evaluate', 'replan')
  const { strategy: s, replan: r, evaluate: e, merge: m } = boxes
  // When a replan is exhausted the turn ends without another dispatch.
  const exitX = r.x - gap / 2
  if (narrow) add('replan', 'merge', `M${r.x} ${r.y + h / 2} H${exitX} V${m.y + h / 2} H${m.x + w + 3}`)
  else
    add(
      'replan',
      'merge',
      `M${r.x} ${r.y + h / 2} H${exitX} V${r.y - vertical / 2} H${m.x + w / 2} V${m.y + h + 3}`,
    )
  const lane = width - (narrow ? 6 : 12)
  const cy = s.y + h * 0.5
  const by = r.y + h * 0.5
  add(
    'replan',
    'strategy',
    `M${r.x + w} ${by} H${lane - 10} Q${lane} ${by} ${lane} ${by - 10} V${cy + 10} Q${lane} ${cy} ${lane - 10} ${cy} H${s.x + w + 3}`,
  )
  const x = e.x + w * 0.74
  const bend = e.y - vertical / 2
  const end = s.x + w * 0.26
  if (narrow) {
    add(
      'evaluate',
      'strategy',
      `M${x} ${e.y} V${bend + 6} Q${x} ${bend} ${x + 6} ${bend} H${end - 6} Q${end} ${bend} ${end} ${bend - 6} V${s.y + h + 3}`,
    )
  } else {
    add(
      'evaluate',
      'strategy',
      `M${x} ${e.y} V${bend + 9} Q${x} ${bend} ${x + 9} ${bend} H${end - 9} Q${end} ${bend} ${end} ${bend - 9} V${s.y + h + 3}`,
    )
  }
  return { boxes, edges, narrow, height: (narrow ? boxes.merge : boxes.replan).y + h + 20 }
}

export function PlannerGraph({
  state,
  profile,
  selected,
  select,
  trace,
  cursor,
}: {
  state: State
  profile: PlanningAgent
  selected: PlannerNode
  select: (node: PlannerNode) => void
  trace?: PlanningTrace
  cursor?: number
}) {
  const tr = useT()
  const id = useId().replace(/[^a-z0-9_-]/gi, '')
  const view = useRef<HTMLDivElement>(null)
  const [width, resize] = useState(720)
  const [zoom, scale] = useState(100)
  useLayoutEffect(() => {
    const el = view.current!
    const update = () => resize(Math.max(284, el.clientWidth))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const { boxes, edges, narrow, height } = mapLayout(width)
  const steps = trace?.steps.slice(0, (cursor ?? trace.steps.length - 1) + 1)
  const visited = steps?.map((s) => s.node).filter((n, i, rows) => n !== rows[i - 1])
  const current = visited?.at(-1)
  const title = trace ? '规划执行图' : '规划配置图'
  const fit = () => {
    const el = view.current
    if (!el) return
    const available = window.innerHeight - (trace ? 250 : 185)
    scale(Math.max(80, Math.min(100, Math.floor((available / height) * 10) * 10)))
    el.scrollTo(0, 0)
    const container = el.closest(trace ? '.pl-left' : '.pl-map')
    container?.scrollIntoView({ block: 'start' })
  }
  return (
    <section className="pl-map panel" aria-label={tr(title)}>
      <header className="pl-map-head">
        <h2>
          <BrainCircuit size={17} />
          {tr(title)}
        </h2>
        <GraphZoom
          className="pl-zoom"
          value={zoom}
          reset={() => scale(100)}
          fit={fit}
          zoomOut={zoom > 80 ? () => scale(zoom - 10) : undefined}
          zoomIn={zoom < 150 ? () => scale(zoom + 10) : undefined}
        />
      </header>
      <div className="pl-viewport graph-grid" ref={view}>
        <div style={{ width: (width * zoom) / 100, height: (height * zoom) / 100, margin: '0 auto' }}>
          <div
            className="pl-canvas"
            style={{ width, height, transform: 'scale(' + zoom / 100 + ')' }}
            data-narrow={narrow}
          >
            <svg width={width} height={height} aria-hidden="true">
              <defs>
                {['base', 'feedback', 'active', 'inactive'].map((k) => (
                  <marker
                    key={k}
                    id={id + k}
                    markerWidth="7"
                    markerHeight="7"
                    refX="5.5"
                    refY="3.5"
                    orient="auto"
                    markerUnits="userSpaceOnUse"
                  >
                    <path className={'pl-arrow ' + k} d="M0 0 L7 3.5 L0 7 Z" />
                  </marker>
                ))}
              </defs>
              {edges.map(({ a, b, d }) => {
                const feedback = a === 'replan' || b === 'replan'
                const done = visited?.some((n, i) => n === a && visited[i + 1] === b)
                if (a === 'replan' && b === 'merge' && !done) return null
                const tone = trace
                  ? done
                    ? 'active'
                    : 'inactive'
                  : feedback
                    ? profile.replans
                      ? 'feedback'
                      : 'inactive'
                    : 'base'
                return (
                  <path
                    key={a + b}
                    d={d}
                    className={'pl-route ' + tone}
                    data-loop={feedback || (a === 'evaluate' && b === 'strategy')}
                    markerEnd={'url(#' + id + tone + ')'}
                  />
                )
              })}
            </svg>
            {nodeKeys.map((node, i) => {
              const box = boxes[node]
              const visits = steps?.filter((s) => s.node === node)
              const step = visits?.at(-1)
              const Icon = nodeIcons[node]
              const summary = trace
                ? step
                  ? tr(step.status === 'running' ? '运行中' : plannerReasons[step.reason])
                  : tr('未经过')
                : nodeSummary(profile, state, node, tr)
              const StatusIcon =
                step?.status === 'done' ? Check : step?.status === 'running' ? Clock3 : TriangleAlert
              return (
                <button
                  key={node}
                  className="pl-node"
                  data-node={node}
                  data-status={step?.status ?? (trace ? 'unseen' : undefined)}
                  data-current={current === node}
                  disabled={!!trace && !trace.steps.some((s) => s.node === node)}
                  style={{ top: box.y, left: box.x, width: box.w, height: box.h }}
                  title={summary}
                  aria-pressed={selected === node}
                  aria-label={tr(plannerNodes[node])}
                  onClick={() => select(node)}
                >
                  <span className="pl-node-top">
                    <span className="pl-symbol">
                      <Icon size={16} />
                    </span>
                    <b>{tr(plannerNodes[node])}</b>
                  </span>
                  <span className="pl-node-note">{summary}</span>
                  <span className="pl-node-meta">
                    {step ? (
                      <>
                        <StatusIcon size={12} />
                        {tr(phaseLabels[step.status])}
                        <span>
                          {(visits?.length ?? 0) > 1
                            ? '× ' + visits!.length
                            : step.duration !== undefined
                              ? step.duration + ' ms'
                              : ''}
                        </span>
                      </>
                    ) : (
                      <>
                        <span>{'0' + (i + 1)}</span>
                        <span className="pl-port" />
                      </>
                    )}
                  </span>
                </button>
              )
            })}
            <aside
              className="pl-map-key"
              style={{
                width: boxes.goal.w,
                left: narrow ? boxes.replan.x : boxes.goal.x,
                top: narrow ? boxes.merge.y : boxes.replan.y,
                height: boxes.goal.h,
              }}
            >
              <span>
                <CheckCheck size={14} />
                {tr(trace ? '已经过' : '顺序执行')}
              </span>
              <span>
                <CornerUpLeft size={14} />
                {tr('反馈路径')}
              </span>
              <span>
                <Gauge size={14} />
                {tr('查询上限')} {trace?.limit ?? profile.maxReads}
              </span>
            </aside>
          </div>
        </div>
      </div>
      <footer className="pl-map-foot">
        <span>{tr(trace ? '按步骤回放当时的决策' : '选择节点调整配置')}</span>
        <span>
          {tr('时间上限')} {(trace?.timeoutMs ?? profile.timeoutMs) / 1000} s
        </span>
      </footer>
    </section>
  )
}
