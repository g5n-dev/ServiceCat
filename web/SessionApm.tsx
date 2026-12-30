import { receiptTitles } from './OrderFlowOutcome'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight,
  AudioLines,
  Bot,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock3,
  CornerDownRight,
  GitFork,
  History,
  List,
  MessageCircle,
  Mic,
  ShieldCheck,
  Square,
  Target,
  Wrench,
} from 'lucide-react'
import {
  sessionTraces,
  turnDag,
  durationOf,
  attemptDuration,
  failureEvent,
  ms,
  nodeState,
  modelDetails,
  modelStats,
  type ApmNode,
  type ApmTurn,
} from '../sessionApm'
import type { Session, State } from '../shared'
import { discardedModel, reflexReceipt } from '../modelEvents'
import { percentile, turnStatus } from '../turns'
import { tokenCounts, type TokenCounts } from '../usage'
import { eventLabels } from './eventLabels'
import { phoneSummary } from './phoneView'
import { GraphZoom } from './GraphZoom'
import { useT } from './i18n'
import { navigateHash, openMessage } from './navigation'
import { estimateNote, formatCount } from './tokenText'
import { Empty, format, stamp, statuses, type PageProps } from './ui'
import './session-apm.css'

const modelNodeLabel = (e: ApmNode['events'][number], fallback: string) =>
  reflexReceipt(e)
    ? '反射层判断'
    : e?.data.stage === 'planner_decomposition'
      ? '任务拆解'
      : e?.data.stage === 'planner_evaluation'
        ? '结果评估'
        : fallback

const kinds = {
  asr: ['语音识别', Mic],
  input: ['用户输入', MessageCircle],
  intent: ['意图识别', Target],
  policy: ['策略校验', ShieldCheck],
  tool: ['工具执行', Wrench],
  model: ['模型调用', Bot],
  reply: ['生成回复', CornerDownRight],
  tts: ['语音合成', AudioLines],
  interrupt: ['打断交互', Square],
} as const
const outcomes = {
  ok: '已记录',
  error: '异常',
  pending: '未完成',
  interrupted: '已打断',
  simulated: '沙盒模拟',
}
const fmt = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString('en-US'))
const timing = (n: number | undefined) => (n === undefined ? '—' : fmt(n) + ' ms')
const rate = (counts: TokenCounts | undefined, duration: number | undefined) =>
  counts?.output != null && duration
    ? (counts.estimated?.includes('output') ? '≈ ' : '') +
      ((counts.output * 1000) / duration).toFixed(1) +
      ' tok/s'
    : '—'
const firstToken = (n: ApmNode) => ms(n.events.find((e) => e.type === 'model.first_token')?.data.durationMs)
function modelName(n: ApmNode) {
  const { model, modelId } = modelDetails(n)
  return model || modelId || '—'
}

function subtitle(n: ApmNode, state: State, tr: (s: string) => string) {
  const e = n.events[0],
    d = e.data
  switch (n.kind) {
    case 'model':
      return modelName(n)
    case 'intent':
      return d.type === 'unknown'
        ? tr('未匹配')
        : (state.rules.find((r) => r.type === d.type)?.name ?? String(d.type ?? '—'))
    case 'tool':
      return state.capabilities.find((c) => c.id === d.capabilityId)?.name ?? String(d.capabilityId ?? '—')
    case 'input':
      return String(d.text ?? tr('收到消息'))
    case 'policy':
      return String(d.reason || tr(statuses[String(d.status)] ?? String(d.status || '已记录')))
    case 'reply':
      return tr('回复耗时')
    default:
      return tr(eventLabels[n.events.at(-1)!.type] ?? n.events.at(-1)!.type)
  }
}

function nodeLabel(n: ApmNode) {
  if (n.kind === 'tool') {
    const type = n.events.findLast((e) => e.type.startsWith('execution.'))?.type
    const resolution = n.events.findLast((e) => e.type === 'execution.reconciled')?.data.outcome
    if (
      (resolution === 'executed' && type === 'execution.completed') ||
      (resolution === 'not_executed' && type === 'execution.failed')
    )
      return receiptTitles[resolution]
    if (type === 'execution.uncertain') return '待核实'
    if (type === 'execution.reconciled') return '已人工核实'
    if (type === 'execution.waiting_approval') return '待审批'
    if (type === 'execution.cancelled') return '已取消'
    if (type === 'execution.queued') return '排队中'
    if (type === 'execution.dispatched') return '执行中'
    if (type === 'execution.completed') return '已完成'
  }
  if (n.kind === 'model' && nodeState(n) === 'ok') return '调用成功'
  return outcomes[nodeState(n)]
}

const width = 156,
  height = 90,
  step = 196,
  pitch = 120
function layout(nodes: ApmNode[]) {
  const levels = new Map<number, ApmNode[]>()
  for (const n of nodes) {
    if (!levels.has(n.depth)) levels.set(n.depth, [])
    levels.get(n.depth)!.push(n)
  }
  const h = Math.max(1, ...Array.from(levels.values(), (l) => l.length)) * pitch
  const positions = new Map<ApmNode, { x: number; y: number }>()
  for (const [level, items] of levels) {
    items.forEach((node, i) =>
      positions.set(node, {
        x: level * step + 20,
        y: h / 2 + (i - (items.length - 1) / 2) * pitch - height / 2,
      }),
    )
  }
  return { positions, w: step * levels.size, h }
}

function Canvas({
  nodes,
  selected,
  state,
  select,
}: {
  nodes: ApmNode[]
  selected: ApmNode
  state: State
  select: (node: ApmNode) => void
}) {
  const tr = useT()
  const viewport = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [zoom, setZoom] = useState<number>()
  const { positions, w, h } = useMemo(() => layout(nodes), [nodes])
  useLayoutEffect(() => {
    const el = viewport.current!
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [])
  const fit = Math.min(1, size.w / w, size.h / h)
  const scale = zoom ?? Math.max(0.79, fit)
  const active = positions.get(selected)!
  useLayoutEffect(() => {
    const el = viewport.current!
    el.scrollLeft = (active.x + width / 2) * scale - el.clientWidth / 2
    el.scrollTop = (active.y + height / 2) * scale - el.clientHeight / 2
  }, [active.x, active.y, scale, size.w, size.h])
  return (
    <div className="apm-canvas graph-grid">
      <div className="apm-pan" ref={viewport}>
        <div className="apm-sizer" style={{ width: w * scale, height: h * scale }}>
          <div className="apm-plane" style={{ width: w, height: h, transform: 'scale(' + scale + ')' }}>
            <svg width={w} height={h} aria-hidden="true">
              {nodes.map((n) =>
                n.parents.map((p) => {
                  const from = positions.get(p)!,
                    to = positions.get(n)!
                  const x = from.x + width,
                    y = from.y + height / 2,
                    b = to.x,
                    d = to.y + height / 2
                  const mid = (x + b) / 2
                  return (
                    <g key={p.id} className={p === selected || n === selected ? 'linked' : ''}>
                      <path d={`M${x} ${y} C${mid} ${y} ${mid} ${d} ${b - 4} ${d}`} />
                      <path d={`M${b - 8} ${d - 4} l5 4 -5 4`} />
                    </g>
                  )
                }),
              )}
            </svg>
            {nodes.map((n) => {
              const { x, y } = positions.get(n)!,
                [label, Icon] = kinds[n.kind]
              const status = nodeState(n),
                desc = subtitle(n, state, tr)
              return (
                <button
                  key={n.id}
                  className={'apm-node ' + status}
                  data-kind={n.kind}
                  style={{ left: x, top: y, width, height }}
                  aria-pressed={n === selected}
                  onClick={() => select(n)}
                  title={desc}
                >
                  <span>
                    <Icon size={16} />
                    <b>{tr(modelNodeLabel(n.events[0], label))}</b>
                    {status === 'error' ? (
                      <CircleAlert size={14} />
                    ) : status === 'pending' ? (
                      <Clock3 size={14} />
                    ) : status === 'ok' ? (
                      <Check size={14} />
                    ) : null}
                  </span>
                  <span className="ellipsis">{desc}</span>
                  <small>
                    {durationOf(n) === undefined
                      ? tr(nodeLabel(n))
                      : (n.kind === 'tool' ? tr('总历时') + ' ' : '') + timing(durationOf(n))}
                    {n.kind === 'model' && firstToken(n) !== undefined && (
                      <span>TTFT {timing(firstToken(n))}</span>
                    )}
                  </small>
                </button>
              )
            })}
          </div>
        </div>
      </div>
      <GraphZoom
        className="apm-zoom"
        value={Math.round(scale * 100)}
        reset={() => setZoom(1)}
        fit={() => setZoom(Math.max(0.35, fit))}
        zoomIn={scale < 1.6 ? () => setZoom(Math.min(1.6, scale + 0.15)) : undefined}
        zoomOut={scale > 0.35 ? () => setZoom(Math.max(0.35, scale - 0.15)) : undefined}
      />
    </div>
  )
}

function NodeDetail({ node, group, go }: { node: ApmNode; group: ApmTurn; go: PageProps['go'] }) {
  const tr = useT()
  const last = node.kind === 'intent' ? node.events[0] : node.events.at(-1)!
  const [title, Icon] = kinds[node.kind]
  const status = nodeState(node)
  const model = node.kind === 'model'
  const { done, provider } = modelDetails(node)
  const tokens = done && tokenCounts(done)
  const duration = durationOf(node)
  const failure = node.events.findLast(failureEvent)
  const fact = (key: string, value: string) => (
    <div>
      <dt>{tr(key)}</dt>
      <dd>{value}</dd>
    </div>
  )
  const task = group.turn?.jobs.find((j) => j.id === last.taskId)
  const at = group.turn?.input.createdAt ?? group.at
  return (
    <aside className="panel apm-detail">
      <div className="between">
        <h2>
          <Icon size={17} />
          {tr(modelNodeLabel(node.events[0], title))}
        </h2>
        <small className={'apm-state ' + status}>{tr(nodeLabel(node))}</small>
      </div>
      <dl>
        {model && fact('模型', modelName(node))}
        {model && fact('服务商', provider || '—')}
        {node.kind === 'intent' && fact('意图', String(last.data.type ?? '—'))}
        {node.kind === 'intent' &&
          typeof last.data.confidence === 'number' &&
          fact('置信度', Math.round(last.data.confidence * 100) + '%')}
        {fact(
          node.kind === 'reply' ? '回复耗时' : node.kind === 'tool' ? '任务总历时' : '耗时',
          timing(duration),
        )}
        {node.kind === 'tool' && fact('本次执行耗时', timing(attemptDuration(node)))}
        {node.kind === 'policy' &&
          last.intentId &&
          fact(
            '策略结果',
            String(
              node.events[0].data.reason || tr(statuses[String(node.events[0].data.status)] ?? '已记录'),
            ),
          )}
        {node.kind === 'asr' && fact('识别排队', timing(ms(last.data.queueMs)))}
        {model && (
          <>
            {fact('首个 Token', timing(firstToken(node)))}
            {fact('输入 Token', formatCount(tokens, 'input'))}
            {fact('输出 Token', formatCount(tokens, 'output'))}
            {fact('总 Token', formatCount(tokens, 'total'))}
            {fact('平均输出速率', rate(tokens, duration))}
          </>
        )}
        {task &&
          fact(
            '尝试次数',
            fmt(ms(node.events.findLast((e) => ms(e.data.attempts) !== undefined)?.data.attempts)),
          )}
        {fact('Trace ID', last.traceId)}
      </dl>
      {model && (
        <p className="apm-note">
          {tokens?.estimated?.length ? tr(estimateNote(tokens)) + ' ' : ''}
          {tr('速率按输出 Token 除以调用总时长计算。缺失的指标显示为 —。')}
        </p>
      )}
      {node.kind === 'tool' && (
        <p className="apm-note">{tr('总历时含排队、审批和重试等待。本次执行从最近一次派发起算。')}</p>
      )}
      {failure && (
        <p className="apm-failure">
          {String(failure.data.error || failure.data.reason || tr(eventLabels[failure.type] ?? failure.type))}
        </p>
      )}
      {task && (
        <button className="apm-link" onClick={() => go('executions', task.id)}>
          {tr('查看任务')}
          <ArrowUpRight size={13} />
        </button>
      )}
      <h3>
        {tr('节点事件')} · {node.events.length}
      </h3>
      <div className="apm-events">
        {node.events.map((e) => (
          <button key={e.id} onClick={() => go('trace', e.id)}>
            <span className="ellipsis">
              {discardedModel(e)
                ? tr('候选未选中') + ' · ' + String(e.data.model || e.data.modelId || '—')
                : tr(eventLabels[e.type] ?? e.type)}
            </span>
            <time title={format(e.time)}>
              {e.time >= at ? '+' : ''}
              {e.time - at} ms
            </time>
            <ArrowUpRight size={13} />
          </button>
        ))}
      </div>
    </aside>
  )
}

export function SessionApm({
  session,
  state,
  go,
  params,
  sessions,
  voice,
}: { session: Session; params: URLSearchParams; sessions: Session[]; voice: boolean } & Pick<
  PageProps,
  'state' | 'go'
>) {
  const tr = useT()
  const groups = useMemo(() => sessionTraces(state, session), [state.tasks, state.events, session])
  const id = params.get('turn')
  const active = params.get('node')
  const current =
    groups.find((g) => g.id === id) ??
    (!id && active ? groups.find((g) => g.events.some((e) => e.id === active)) : undefined) ??
    groups[0]
  const index = groups.indexOf(current)
  const graph = useMemo(() => (current ? turnDag(current) : []), [current])
  const requested = graph.find((n) => n.events.some((e) => e.id === active))
  const selected =
    requested ??
    graph.find((n) => nodeState(n) === 'error') ??
    graph.find((n) => n.kind === 'model') ??
    graph.at(-1)
  const turns = groups.flatMap((g) => (g.turn ? [g.turn] : []))
  const events = groups.flatMap((g) => g.events)
  const summary = modelStats(events)
  const receipts = summary.completed + (summary.discarded ?? 0)
  const label = (g: ApmTurn) =>
    g.turn ? tr('轮次') + ' ' + g.turn.ordinal : tr('独立链路') + ' · ' + stamp(g.at, true)
  const calls = useMemo(
    () =>
      groups.flatMap((group) =>
        group.events.some((e) => e.type.startsWith('model.'))
          ? turnDag(group)
              .filter((n) => n.kind === 'model')
              .map((node) => ({ node, group }))
          : [],
      ),
    [groups],
  )
  const [showAll, expand] = useState(false)
  const direction = voice && params.get('direction')
  const filtered = direction === 'inbound' || direction === 'outbound'
  function move(group?: ApmTurn, node?: ApmNode, sessionId = session.id) {
    const query = new URLSearchParams({ view: 'apm' })
    if (voice) query.set('tab', 'voice')
    if (filtered) query.set('direction', direction)
    if (group) query.set('turn', group.id)
    if (node) query.set('node', node.id)
    navigateHash('trace/' + encodeURIComponent(sessionId) + '?' + query, true)
  }
  function focus(group: ApmTurn, node: ApmNode) {
    move(group, node)
    requestAnimationFrame(() => document.querySelector('.apm-work')?.scrollIntoView({ block: 'nearest' }))
  }
  // An explicit selection stays pinned across views. An unpinned live view
  // and an expired link keep their existing session-level destinations.
  const originalEvent = current?.events.find((e) => e.id === active)
  const pinned = id ? current?.id === id : !!originalEvent
  function openSession() {
    if (!pinned || !current?.turn) return go('sessions', session.id)
    openMessage(session.id, current.turn.input.id)
  }
  function openEvents() {
    // A node can contain several events. Keep the exact incoming event,
    // even when it is not the first event that supplied the node's ID.
    const event = pinned ? (originalEvent?.id ?? selected?.id ?? current?.events.at(-1)?.id) : undefined
    if (!event && !filtered) return go('trace', session.id, voice ? 'voice' : '')
    const query = new URLSearchParams()
    if (event) query.set('event', event)
    if (voice) query.set('tab', 'voice')
    if (filtered) query.set('direction', direction)
    navigateHash('trace/' + encodeURIComponent(session.id) + '?' + query)
  }
  const metric = (name: string, value: string, info: string) => (
    <div>
      <span>{tr(name)}</span>
      <b>{value}</b>
      <small>{info}</small>
    </div>
  )
  return (
    <div className="page apm">
      <header className="page-head">
        <div>
          <h1>{tr('会话 APM')}</h1>
          <p>
            {tr('按轮次查看调用关系、响应耗时与模型用量。仅统计当前保留的事件。')}
            {summary.estimated?.length ? ' ' + tr('≈ 表示本地估算。') : ''}
            {summary.discarded ? ' ' + tr('未选中的并行结果仅计入 Token 用量，不计入响应耗时和成功率。') : ''}
            {(summary.total !== null && summary.totals < receipts) ||
            [summary.inputs, summary.outputs].some((n) => n > 0 && n < receipts)
              ? ' ' + tr('≥ 表示仅汇总有数据的调用。')
              : ''}
          </p>
        </div>
        <div className="apm-tools">
          <select
            aria-label={tr('选择会话')}
            value={session.id}
            onChange={(e) => move(undefined, undefined, e.target.value)}
          >
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.phone && phoneSummary(s, tr) + ' · '}
                {s.name} · {s.id}
              </option>
            ))}
          </select>
          <button className="btn" onClick={openSession}>
            <MessageCircle size={15} />
            {tr('查看会话')}
          </button>
          <button className="btn" onClick={openEvents}>
            <List size={15} />
            {tr('事件列表')}
          </button>
          <button
            className="btn"
            onClick={() => {
              const query = new URLSearchParams({ view: 'path' })
              if (voice) query.set('tab', 'voice')
              if (filtered) query.set('direction', direction)
              if (current) query.set('turn', current.id)
              navigateHash('trace/' + encodeURIComponent(session.id) + '?' + query)
            }}
          >
            {tr('运行链路图')}
          </button>
        </div>
      </header>
      <section className="panel apm-summary" aria-label={tr('会话指标')}>
        {metric(
          '回复 P95',
          timing(percentile(turns, 0.95)),
          'P50  ' + timing(percentile(turns, 0.5)) + ' · ' + turns.length + ' ' + tr('轮次'),
        )}
        {metric(
          '模型调用',
          fmt(calls.length),
          tr('调用成功') + ' ' + summary.completed + ' · ' + tr('异常') + ' ' + summary.failed,
        )}
        {metric('首个 Token', timing(summary.first), 'TTFT · P50')}
        {metric(
          '总 Token',
          formatCount(summary, 'total', summary.totals < receipts),
          tr('输入') +
            ' ' +
            formatCount(summary, 'input', summary.inputs < receipts) +
            ' · ' +
            tr('输出') +
            ' ' +
            formatCount(summary, 'output', summary.outputs < receipts),
        )}
      </section>
      <div className="apm-work">
        <section className="panel apm-view">
          <div className="apm-bar">
            <h2>
              <GitFork size={16} />
              {tr('调用拓扑')} <small>DAG</small>
            </h2>
            {current && (
              <div className="apm-tools">
                <button
                  className="icon-btn"
                  aria-label={tr('上一轮')}
                  disabled={index === groups.length - 1}
                  onClick={() => move(groups[index + 1])}
                >
                  <ChevronLeft size={16} />
                </button>
                <select
                  value={current.id}
                  aria-label={tr('选择轮次')}
                  onChange={(e) => move(groups.find((g) => g.id === e.target.value))}
                >
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {label(g)}
                      {g.turn ? ' · ' + (g.turn.input.text.slice(0, 24) || tr('附件')) : ''}
                    </option>
                  ))}
                </select>
                <button
                  className="icon-btn"
                  aria-label={tr('下一轮')}
                  disabled={index === 0}
                  onClick={() => move(groups[index - 1])}
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            )}
          </div>
          {current?.turn && (
            <div className="apm-utterance">
              <span>{tr(turnStatus(current.turn))}</span>
              <p>{current.turn.input.text || tr('附件')}</p>
              <button className="apm-link" onClick={() => go('quality', current.turn!.input.id, 'metrics')}>
                {tr('查看轮次')}
                <ArrowUpRight size={14} />
              </button>
            </div>
          )}
          {id && id !== current?.id && (
            <div role="status" className="apm-note">
              {tr('该轮次已不在当前记录中，已切换到最新链路。')}
            </div>
          )}
          {active && !requested && (!id || id === current?.id) && (
            <div role="status" className="apm-note">
              {tr('该事件没有对应节点，已显示当前链路。')}
            </div>
          )}
          {selected ? (
            <Canvas
              key={current.id}
              nodes={graph}
              selected={selected}
              state={state}
              select={(n) => move(current, n)}
            />
          ) : (
            <Empty>{tr('没有可关联的链路事件')}</Empty>
          )}
          <footer>
            <History size={14} />
            {tr('连线表示处理依赖，节点耗时可能重叠。点击节点查看原始事件。')}
          </footer>
        </section>
        {selected ? (
          <NodeDetail node={selected} group={current} go={go} />
        ) : (
          <aside className="panel apm-detail">
            <Empty>{tr('暂无事件记录')}</Empty>
          </aside>
        )}
      </div>
      <section className="panel apm-models">
        <div className="between">
          <h2>
            <Bot size={17} />
            {tr('模型调用明细')} · {calls.length}
          </h2>
          {calls.length > 12 && (
            <button className="apm-link" onClick={() => expand(!showAll)}>
              {tr(showAll ? '收起' : '查看全部')}
            </button>
          )}
        </div>
        {calls.length ? (
          <div className="apm-table-scroll">
            <table>
              <thead>
                <tr>
                  {[
                    '轮次',
                    '模型',
                    '状态',
                    '首个 Token',
                    '耗时',
                    '输入 Token',
                    '输出 Token',
                    '总 Token',
                    '平均输出速率',
                  ].map((title) => (
                    <th key={title}>{tr(title)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {calls.slice(0, showAll ? undefined : 12).map(({ node, group }) => {
                  const { done } = modelDetails(node),
                    t = done ? tokenCounts(done) : undefined
                  return (
                    <tr key={node.id} className={node.id === selected?.id ? 'chosen' : ''}>
                      <td>
                        <button className="apm-link" onClick={() => focus(group, node)}>
                          {label(group)} <ArrowUpRight size={12} />
                        </button>
                      </td>
                      <td>{modelName(node)}</td>
                      <td>{tr(nodeLabel(node))}</td>
                      <td>{timing(firstToken(node))}</td>
                      <td>{timing(durationOf(node))}</td>
                      <td>{formatCount(t, 'input')}</td>
                      <td>{formatCount(t, 'output')}</td>
                      <td>{formatCount(t, 'total')}</td>
                      <td>{rate(t, durationOf(node))}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="apm-note">{tr('当前记录未包含模型调用，本地规则回复不计入模型用量。')}</p>
        )}
      </section>
    </div>
  )
}
