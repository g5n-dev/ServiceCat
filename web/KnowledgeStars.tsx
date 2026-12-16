import { ontologyLabels as names } from './ontologyLabels'
import { LinkedEvidence } from './LinkedEvidence'
import { openKnowledgeHit } from './KnowledgeHit'
import { GraphZoom } from './GraphZoom'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpLeft,
  BookOpen,
  Crosshair,
  Edit3,
  FileText,
  Link2,
  Plus,
  Search,
  Trash2,
} from 'lucide-react'
import {
  manualNodeTypes,
  manualEdgeTypes,
  type Ontology,
  type OntologyNode as Node,
  type OntologyEdge as Edge,
  type EdgeType,
} from '../ontology'
import type { LibraryView } from '../knowledge'
import { useT } from './i18n'
import { api, Modal, toast } from './ui'
import { navigateHash, seedVisitState, useVisitState } from './navigation'
import './knowledge-stars.css'

const rel: Record<EdgeType, string> = {
  belongsTo: '属于',
  hasKeyword: '关键词',
  triggeredBy: '触发词',
  invokes: '调用',
  hasChild: '子意图',
  related: '相关',
  contains: '包含',
  requires: '依赖',
  appliesTo: '适用于',
  synonym: '同义',
  references: '引用',
}
const origins = {
  tenant: '租户知识',
  platform: '平台知识',
  rule: '业务配置',
  shared: '共享概念',
  manual: '人工维护',
}
const statuses = {
  draft: '草稿',
  modified: '有新草稿',
  published: '已发布',
  enabled: '已启用',
  disabled: '已停用',
}
const tone = (n: Node) =>
  (
    ({
      document: 'var(--accent)',
      category: 'var(--orange)',
      keyword: 'var(--blue)',
      intent: 'var(--violet)',
      capability: 'var(--secondary)',
    }) as Record<string, string>
  )[n.type] || 'var(--muted)'
const endpoint = '/knowledge/ontology'
const other = (e: Edge, id: string) => (e.from === id ? e.to : e.from)
type Network = ReturnType<typeof graph>
function graph(data: Ontology) {
  const byId = new Map(data.nodes.map((n) => [n.id, n]))
  const adjacent = new Map(data.nodes.map((n) => [n.id, [] as Edge[]]))
  for (const edge of data.edges) {
    if (byId.has(edge.from) && byId.has(edge.to)) {
      adjacent.get(edge.from)!.push(edge)
      adjacent.get(edge.to)!.push(edge)
    }
  }
  const degree = (n: Node) => adjacent.get(n.id)!.length
  const sorted = [...data.nodes].sort((a, b) => degree(b) - degree(a))
  return { byId, adjacent, sorted }
}
// Lay out a bounded neighbourhood. Overflow remains discoverable in the relationship list and index.
function sky(network: Network, focus: Node, w: number, h: number) {
  const neighbors = (n: Node) => network.adjacent.get(n.id)!.map((e) => network.byId.get(other(e, n.id))!)
  const points = new Map<string, { node: Node; x: number; y: number; level: number }>()
  const place = (node: Node, x: number, y: number, level: number) =>
    points.set(node.id, { node, x, y, level })
  place(focus, w / 2, h / 2, 0)
  const direct = neighbors(focus)
  const nearby = new Set(direct)
  const queue = [...new Set([...direct, ...direct.flatMap(neighbors), ...network.sorted])].filter(
    (n) => n !== focus,
  )
  const compact = w < 470
  const inset = compact ? 38 : 65
  const rx = (w - 2 * inset) / 2,
    ry = h / 2 - 76
  const slots = compact ? [4, 6] : w < 650 ? [5, 10] : [7, 14]
  const first = Math.min(slots[0], Math.max(3, direct.length))
  for (const [ring, cap] of [first, slots[1]].entries()) {
    const count = Math.min(cap, queue.length)
    const radius = ring ? 1 : compact ? 0.59 : 0.52
    const phase = compact ? Math.PI / 2 : ring ? 0.65 : 0.34
    const candidates = queue.splice(0, count)
    const slots = Array.from({ length: count }, (_, i) => i)
    for (const node of candidates) {
      const anchor =
        ring &&
        neighbors(node)
          .map((n) => points.get(n.id))
          .find((p) => p && p.level === 1)
      if (anchor) {
        const theta = Math.atan2((anchor.y - h / 2) / ry, (anchor.x - w / 2) / rx)
        slots.sort(
          (a, b) =>
            Math.cos((2 * Math.PI * b) / count - phase - theta) -
            Math.cos((2 * Math.PI * a) / count - phase - theta),
        )
      }
      const i = slots.shift()!
      const angle = (2 * Math.PI * i) / count - phase

      place(
        node,
        w / 2 + rx * radius * Math.cos(angle),
        h / 2 + ry * radius * Math.sin(angle),
        nearby.has(node) ? 1 : 2,
      )
    }
  }
  const lines: { id: string; d: string; active: boolean }[] = []
  for (const a of points.values())
    for (const e of network.adjacent.get(a.node.id)!) {
      const b = points.get(e.to)
      if (e.from !== a.node.id || !b) continue
      const dx = b.x - a.x,
        dy = b.y - a.y,
        dist = Math.hypot(dx, dy) || 1
      const sx = a.x + (dx / dist) * (a.level ? 12 : 23),
        sy = a.y + (dy / dist) * (a.level ? 12 : 23)
      const ex = b.x - (dx / dist) * (b.level ? 13 : 24),
        ey = b.y - (dy / dist) * (b.level ? 13 : 24)
      lines.push({
        id: e.id,
        d:
          'M' +
          sx +
          ' ' +
          sy +
          ' Q' +
          ((sx + ex) / 2 - dy * 0.09) +
          ' ' +
          ((sy + ey) / 2 + dx * 0.09) +
          ' ' +
          ex +
          ' ' +
          ey,
        active: !a.level || !b.level,
      })
    }
  return { points: [...points.values()], lines, rx, ry }
}
function Constellation({
  network,
  focus,
  choose,
}: {
  network: Network
  focus: Node
  choose: (id: string) => void
}) {
  const tr = useT()
  const box = useRef<HTMLDivElement>(null)
  const [[w, h], size] = useState([700, 530])
  const [zoom, scale] = useState(1)
  useEffect(() => {
    const watcher = new ResizeObserver(([e]) =>
      size([Math.max(238, e.contentRect.width), Math.max(300, e.contentRect.height)]),
    )
    watcher.observe(box.current!)
    return () => watcher.disconnect()
  }, [])
  const chart = useMemo(() => sky(network, focus, w, h), [network, focus, w, h])
  return (
    <div className="ks-space graph-grid" ref={box}>
      <div className="ks-scope">
        <i />
        {tr('局部星图')} · {chart.points.length} / {network.sorted.length}
      </div>
      <GraphZoom
        className="ks-zoom"
        value={Math.round(zoom * 100)}
        zoomOut={zoom <= 0.8 ? undefined : () => scale((x) => x - 0.2)}
        zoomIn={zoom >= 1.59 ? undefined : () => scale((x) => x + 0.2)}
        reset={() => scale(1)}
      />
      <svg width="100%" height="100%" aria-label={tr('知识本体关系图')} role="group">
        <defs>
          <radialGradient id="ks-light">
            <stop stopColor="var(--panel)" />
            <stop offset=".24" stopColor="var(--panel)" stopOpacity=".4" />
            <stop offset="1" stopColor="var(--panel)" stopOpacity="0" />
          </radialGradient>
          <marker
            id="ks-tip"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path fill="var(--graph-edge)" d="M0,0 L10,5 L0,10Z" />
          </marker>
        </defs>
        <g
          transform={
            'translate(' +
            w / 2 +
            ' ' +
            h / 2 +
            ') scale(' +
            zoom +
            ') translate(' +
            -w / 2 +
            ' ' +
            -h / 2 +
            ')'
          }
        >
          {[0.52, 1].map((r) => (
            <ellipse
              key={r}
              cx={w / 2}
              cy={h / 2}
              rx={r * chart.rx}
              ry={r * chart.ry}
              stroke="var(--muted)"
              strokeOpacity=".32"
              strokeDasharray="2 5"
              fill="none"
            />
          ))}
          {chart.lines.map((e) => (
            <path
              key={e.id}
              d={e.d}
              fill="none"
              stroke={e.active ? 'var(--accent)' : 'var(--graph-edge)'}
              strokeWidth={e.active ? 1.25 : 1}
              opacity={e.active ? 0.9 : 0.72}
              markerEnd="url(#ks-tip)"
            />
          ))}
          {chart.points.map(({ node: n, x, y, level }) => {
            const r = level === 0 ? 12 : level === 1 ? 6 : 4
            const name = n.name
            const len = w < 470 ? (level ? 4 : 6) : level ? 8 : 15
            const label = Array.from(name).length > len ? Array.from(name).slice(0, len).join('') + '…' : name
            return (
              <g
                key={n.id}
                transform={'translate(' + x + ' ' + y + ')'}
                role="button"
                tabIndex={0}
                aria-label={tr(names[n.type]) + ' · ' + name}
                aria-pressed={!level}
                className="ks-star"
                color={tone(n)}
                onClick={() => {
                  scale(1)
                  choose(n.id)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    scale(1)
                    choose(n.id)
                  }
                }}
              >
                <title>{name}</title>
                <circle r={r * 3.9} fill="currentColor" opacity=".1" style={{ filter: 'blur(6px)' }} />
                <circle r={r + 5} fill="none" opacity={level ? 0.35 : 0.78} stroke="currentColor" />
                {!level && (
                  <circle
                    r={r + 12}
                    fill="none"
                    stroke="currentColor"
                    strokeOpacity=".48"
                    strokeDasharray="2 7"
                  />
                )}
                <circle r={r} fill="currentColor" />
                <circle r={r * 0.7} fill="url(#ks-light)" />
                <circle r={19} fill="transparent" />
                <text
                  textAnchor="middle"
                  y={level ? 23 : 43}
                  fontSize={level ? 12 : 15}
                  fontWeight={level ? 500 : 700}
                  fill={level === 2 ? 'var(--secondary)' : 'var(--text)'}
                >
                  {label}
                </text>
              </g>
            )
          })}
        </g>
      </svg>
      <div className="ks-legend">
        {[...new Map(chart.points.map(({ node: n }) => [tone(n), n])).values()].map((n) => (
          <span key={n.type}>
            <i style={{ background: tone(n) }} />
            {tr(n.source === 'manual' ? '人工维护' : names[n.type])}
          </span>
        ))}
      </div>
    </div>
  )
}

type Action = { entity: 'edges' | 'nodes'; current?: Node | Edge; remove?: boolean }
function Edit({
  action,
  from,
  network,
  close,
  done,
}: {
  action: Action
  from: string
  network: Network
  close: () => void
  done: (data: Ontology, id: string) => void
}) {
  const tr = useT()
  const { entity, current, remove } = action
  const edge = entity === 'edges'
  const item = current && 'to' in current ? current : undefined
  const [title, set] = useState(current && 'name' in current ? current.name : '')
  const [type, change] = useState<string>(current?.type ?? (edge ? 'related' : 'concept'))
  const [text, describe] = useState(current?.description ?? '')
  const [a, first] = useState(item?.from ?? from),
    [b, second] = useState(item?.to ?? '')
  const [error, warn] = useState(''),
    [busy, wait] = useState(false)
  async function submit() {
    if (busy) return
    wait(true)
    warn('')
    const revision = current?.revision
    const body = remove
      ? { revision }
      : {
          ...(edge ? { from: a, to: b } : { name: title.trim() }),
          type,
          description: text.trim() || undefined,
          revision,
        }
    try {
      const data = await api<Ontology>(
        endpoint + '/' + entity + (current ? '/' + encodeURIComponent(current.id) : ''),
        body,
        remove ? 'DELETE' : current ? 'PUT' : 'POST',
      )
      const id = edge
        ? a
        : remove
          ? ''
          : (current?.id ??
            data.nodes.find((n) => n.source === 'manual' && !network.byId.has(n.id))?.id ??
            '')
      done(data, id)
      toast(tr('知识星图已更新'))
    } catch (e) {
      warn((e as Error).message)
      wait(false)
    }
  }
  const select = (value: string, pick: (s: string) => void, label: string) => (
    <label className="field">
      {tr(label)}
      <select value={value} onChange={(e) => pick(e.target.value)}>
        <option value="">{tr('选择实体')}</option>
        {network.sorted.map((n) => (
          <option value={n.id} key={n.id}>
            {n.name} · {tr(names[n.type])} · {tr(origins[n.source])}
          </option>
        ))}
      </select>
    </label>
  )
  return (
    <Modal
      title={tr(
        remove
          ? edge
            ? '删除关系'
            : '删除实体'
          : current
            ? edge
              ? '编辑关系'
              : '编辑实体'
            : edge
              ? '建立关系'
              : '新建实体',
      )}
      onClose={() => !busy && close()}
    >
      <div className="form">
        {remove ? (
          <p>
            {item ? network.byId.get(a)?.name + ' → ' + network.byId.get(b)?.name : title} ·{' '}
            {tr(edge ? '确认移除此关系？' : '删除实体将同时移除相关的人工关系。')}
          </p>
        ) : (
          <>
            {edge ? (
              select(a, first, '起点实体')
            ) : (
              <label className="field">
                {tr('实体名称')}
                <input
                  data-initial-focus
                  maxLength={80}
                  value={title}
                  onChange={(e) => set(e.target.value)}
                />
              </label>
            )}
            <label className="field">
              {tr(edge ? '关系类型' : '实体类型')}
              <select value={type} onChange={(e) => change(e.target.value)}>
                {edge
                  ? manualEdgeTypes.map((t) => (
                      <option key={t} value={t}>
                        {tr(rel[t])}
                      </option>
                    ))
                  : manualNodeTypes.map((t) => (
                      <option key={t} value={t}>
                        {tr(names[t])}
                      </option>
                    ))}
              </select>
            </label>
            {edge && select(b, second, '终点实体')}
            <label className="field">
              {tr('说明')}
              <textarea maxLength={500} value={text} onChange={(e) => describe(e.target.value)} />
            </label>
          </>
        )}
        {error && <p role="alert">{tr(error)}</p>}
        <div className="foot">
          <button className="btn" disabled={busy} onClick={close}>
            {tr('取消')}
          </button>
          <button
            className={'btn ' + (remove ? 'danger' : 'primary')}
            disabled={busy || (!remove && (edge ? !a || !b || a === b : !title.trim()))}
            onClick={submit}
          >
            {tr(remove ? '确认删除' : '保存')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

export function KnowledgeStars({ library }: { library: LibraryView }) {
  const tr = useT()
  const [data, update] = useState<Ontology>(),
    [error, warn] = useState(''),
    [attempt, retry] = useState(0)
  const [path, trail] = useVisitState<string[]>('kb.star.history', [])
  const [query, filter] = useState(''),
    [type, kind] = useState(''),
    [action, edit] = useState<Action>()
  const [draftId, read] = useState('')
  useEffect(() => {
    const c = new AbortController()
    api<Ontology>(endpoint, undefined, undefined, c.signal)
      .then((d) => {
        if (!c.signal.aborted) {
          update(d)
          warn('')
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) warn(e.message)
      })
    return () => c.abort()
  }, [attempt])
  const network = useMemo(() => graph(data ?? { nodes: [], edges: [], truncated: false }), [data])
  const { byId, sorted, adjacent } = network
  const initial = sorted.find((n) => n.type === 'category' && n.source === 'tenant') ?? sorted[0]
  const focus = byId.get(path.at(-1) ?? '') ?? initial
  const choose = (id: string) => {
    if (id && focus?.id !== id) trail([...(path.length ? path : focus ? [focus.id] : []), id].slice(-40))
    filter('')
    kind('')
  }
  const results = sorted.filter(
    (n) => (!type || type === n.type) && n.name.toLowerCase().includes(query.trim().toLowerCase()),
  )
  const scope = focus?.source === 'platform' ? 'platform' : 'tenant'
  const doc =
    focus?.type === 'document' && focus.ref
      ? library[scope].find((x) => x.id === focus.ref && x.entityId === focus.id)
      : undefined
  const draft = doc && (!doc.publishedAt || doc.modified) ? doc : undefined
  const edges = focus ? (adjacent.get(focus.id) ?? []) : []
  const buttons = (current: Node | Edge) => {
    const entity = 'to' in current ? 'edges' : 'nodes'
    return (
      current.source === 'manual' && (
        <>
          <button
            className="icon-btn"
            title={tr(entity === 'nodes' ? '编辑实体' : '编辑关系')}
            onClick={() => edit({ entity, current })}
          >
            <Edit3 size={14} />
          </button>
          <button
            className="icon-btn"
            title={tr(entity === 'nodes' ? '删除实体' : '删除关系')}
            onClick={() => edit({ entity, current, remove: true })}
          >
            <Trash2 size={14} />
          </button>
        </>
      )
    )
  }
  if (error)
    return (
      <div className="empty" role="alert">
        {tr(error)}{' '}
        <button className="btn" onClick={() => retry(attempt + 1)}>
          {tr('重试')}
        </button>
      </div>
    )
  if (!data) return <div className="empty">{tr('正在读取知识库…')}</div>
  return (
    <section className="ks">
      <div className="ks-head">
        <button
          className="btn"
          title={tr('上个实体')}
          disabled={path.length < 2}
          onClick={() => trail(path.slice(0, -1))}
        >
          <ArrowLeft size={15} />
        </button>
        <button
          className="btn"
          title={tr('回到中心')}
          onClick={() => {
            trail([])
            filter('')
            kind('')
          }}
        >
          <Crosshair size={15} />
        </button>
        <label>
          <Search size={15} />
          <input
            type="search"
            placeholder={tr('搜索实体')}
            aria-label={tr('搜索实体')}
            value={query}
            onChange={(e) => filter(e.target.value)}
          />
        </label>
        <select aria-label={tr('实体类型')} value={type} onChange={(e) => kind(e.target.value)}>
          <option value="">
            {tr('所有实体')} · {sorted.length}
          </option>
          {[...new Set(sorted.map((n) => n.type))].map((t) => (
            <option value={t} key={t}>
              {tr(names[t])}
            </option>
          ))}
        </select>
        <button className="btn primary" onClick={() => edit({ entity: 'nodes' })}>
          <Plus size={15} />
          {tr('新建实体')}
        </button>
      </div>
      {data.truncated && <p role="status">{tr('图谱已达到显示上限，仅展示部分自动关系。')}</p>}
      <div className="ks-body panel">
        {focus && <Constellation network={network} focus={focus} choose={choose} />}
        <aside>
          {query || type ? (
            <>
              <div className="between">
                <b>
                  {tr('搜索结果')} · {results.length}
                </b>
                <button
                  className="btn sm"
                  onClick={() => {
                    filter('')
                    kind('')
                  }}
                >
                  {tr('清空')}
                </button>
              </div>
              {results.map((n) => (
                <button key={n.id} className="ks-item" onClick={() => choose(n.id)}>
                  <span>
                    {n.name}
                    <small>
                      {tr(names[n.type])} · {tr(origins[n.source])}
                    </small>
                  </span>
                  <ArrowRight size={14} />
                </button>
              ))}
            </>
          ) : focus ? (
            <>
              <div className="ks-row">
                <span className="tag green">{tr(names[focus.type])}</span>
                <small>{tr(origins[focus.source])}</small>
                <div className="space" />
                {buttons(focus)}
              </div>
              <h2>{focus.name}</h2>
              <div className="ks-case-actions">
                <button
                  className="ks-doc"
                  onClick={() => {
                    navigateHash('quality?tab=metrics')
                    seedVisitState('case.scope', { kind: 'ontology', key: focus.id })
                  }}
                >
                  <BookOpen size={14} />
                  {tr('关联案例')}
                </button>
                <LinkedEvidence node={focus} />
              </div>
              {focus.status && <p>{tr(statuses[focus.status])}</p>}
              {focus.description && <p>{focus.description}</p>}
              {focus.type === 'document' && focus.liveRevision && focus.ref && (
                <button
                  className="ks-doc"
                  onClick={() =>
                    openKnowledgeHit({
                      scope,
                      id: focus.ref!,
                      entityId: focus.id,
                      liveRevision: focus.liveRevision,
                    })
                  }
                >
                  <BookOpen size={14} />
                  {tr('查看原文')}
                </button>
              )}
              {draft && (
                <button className="ks-doc" onClick={() => read(focus.id)}>
                  <FileText size={14} />
                  {tr('查看草稿')}
                </button>
              )}
              <div className="ks-list between">
                <b>
                  {tr('关联关系')} · {edges.length}
                </b>
                <button
                  className="btn sm"
                  disabled={sorted.length < 2}
                  onClick={() => edit({ entity: 'edges' })}
                >
                  <Link2 size={14} />
                  {tr('建立关系')}
                </button>
              </div>
              {!edges.length && <p>{tr('尚未关联其他实体')}</p>}
              {edges.map((e) => {
                const out = e.from === focus.id
                const n = byId.get(other(e, focus.id))!
                return (
                  <div className="ks-row" key={e.id}>
                    <button className="ks-item" onClick={() => choose(n.id)}>
                      <span>
                        <small>
                          {out ? <ArrowRight size={12} /> : <ArrowUpLeft size={12} />}
                          {tr(rel[e.type])} · {tr(names[n.type])}
                        </small>
                        {n.name}
                        {e.description && <small>{e.description}</small>}
                      </span>
                    </button>
                    {buttons(e)}
                  </div>
                )
              })}
            </>
          ) : (
            <p>{tr('暂无实体，请先添加知识或新建实体。')}</p>
          )}
        </aside>
      </div>
      {action && (
        <Edit
          action={action}
          from={focus?.id ?? ''}
          network={network}
          close={() => edit(undefined)}
          done={(d, id) => {
            update(d)
            if (id) choose(id)
            else trail([])
            edit(undefined)
          }}
        />
      )}
      {draft && draftId && draftId === draft.entityId && (
        <Modal title={tr('草稿') + ' · ' + draft.title} onClose={() => read('')}>
          <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{draft.content}</div>
        </Modal>
      )}
    </section>
  )
}
