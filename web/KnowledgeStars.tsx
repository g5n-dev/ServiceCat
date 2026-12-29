import { edgeLabels as rel, identifierLabels, ontologyLabels as names } from './ontologyLabels'
import { IdentifierRule, identifierPattern, validRule } from './IdentifierRule'
import { LinkedEvidence } from './LinkedEvidence'
import { openKnowledgeHit } from './KnowledgeHit'
import { Constellation, preview, tone } from './KnowledgeSky'
import { graph, other, type Network } from './knowledgeLayout'
import { SignalSwitch } from './Preferences'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
} from '../ontology'
import type { LibraryView } from '../knowledge'
import { useT } from './i18n'
import { api, Modal, toast } from './ui'
import { navigateHash, seedVisitState, useVisitState } from './navigation'
import './knowledge-stars.css'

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
const endpoint = '/knowledge/ontology'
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
  const node = current && 'name' in current ? current : undefined
  const [title, set] = useState(node?.name ?? '')
  const [identifier, identify] = useState(node?.identifier)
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
          ...(edge
            ? { from: a, to: b }
            : {
                name: title.trim(),
                // PUT omits unchanged rules and uses null for an explicit removal.
                identifier: identifier === node?.identifier ? undefined : (identifier ?? null),
              }),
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
      className="signal-dialog"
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
            {edge ? (
              select(b, second, '终点实体')
            ) : (
              <IdentifierRule rule={identifier} previous={node?.identifier} change={identify} />
            )}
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
            disabled={
              busy ||
              (!remove &&
                (edge ? !a || !b || a === b : !title.trim() || (identifier && !validRule(identifier))))
            }
            onClick={submit}
          >
            {tr(remove ? '确认删除' : '保存')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

type Lookup = { type: string; query: string }
type Selection = Lookup & { id: string; scrollTop: number; index: number }
function matching({ sorted, review }: Network, { type, query }: Lookup) {
  const needle = query.trim().toLowerCase()
  return type || needle
    ? sorted.filter(
        (n) =>
          (!type || (type === 'review' ? review.has(n.id) : type === n.type)) &&
          (n.name.toLowerCase().includes(needle) || n.identifier?.prefix.toLowerCase().includes(needle)),
      )
    : sorted
}

// The graph and document library are independent reads. Start both on
// navigation, but only allow inspection and editing once both have loaded.
export function KnowledgeStars({ library }: { library: LibraryView | undefined }) {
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
  const aside = useRef<HTMLElement>(null)
  const [lastList, remember] = useState<Selection>()
  const restore = useRef<Selection | undefined>(undefined)
  const network = useMemo(() => graph(data ?? { nodes: [], edges: [], truncated: false }), [data])
  // Keep a local return point, never a second copy of the graph. Editing a
  // relationship may resolve more than one previously isolated entity.
  const results = useMemo(() => matching(network, { type, query }), [network, type, query])
  const remaining = useMemo(() => (lastList ? matching(network, lastList) : []), [network, lastList])
  useLayoutEffect(() => {
    const panel = aside.current
    if (!panel) return
    const back = restore.current
    restore.current = undefined
    panel.scrollTop = back?.scrollTop ?? 0
    if (!back) return
    const items = Array.from(panel.querySelectorAll<HTMLButtonElement>('.ks-item'))
    const target =
      items.find((el) => el.dataset.ksNode === back.id) ?? items[Math.min(back.index, items.length - 1)]
    if (!target) return
    target.focus({ preventScroll: true })
    const box = target.getBoundingClientRect()
    const outer = panel.getBoundingClientRect()
    if (box.top < outer.top) panel.scrollTop -= outer.top - box.top
    else if (box.bottom > outer.bottom) panel.scrollTop += box.bottom - outer.bottom
  }, [path, query, type])
  if (!library) return <div className="empty">{tr('正在读取知识库…')}</div>
  const { byId, sorted, adjacent, review } = network
  const initial = sorted.find((n) => n.type === 'category' && n.source === 'tenant') ?? sorted[0]
  const selected = byId.get(path.at(-1) ?? '')
  const focus = selected ?? initial
  const choose = (id: string) => {
    if (id && focus?.id !== id) trail([...(path.length ? path : focus ? [focus.id] : []), id].slice(-40))
    filter('')
    kind('')
  }
  const openResult = (id: string, index: number) => {
    remember(
      type === 'review' || results.length > 1
        ? { type, query, id, index, scrollTop: aside.current?.scrollTop ?? 0 }
        : undefined,
    )
    choose(id)
  }
  const returnToList = () => {
    if (!lastList) return
    restore.current = lastList
    filter(lastList.query)
    kind(lastList.type)
    remember(undefined)
  }
  const cursor = remaining.findIndex((n) => n.id === lastList?.id)
  const next =
    lastList?.type === 'review' && remaining.length > 0
      ? remaining[(cursor < 0 ? lastList.index : cursor + 1) % remaining.length]
      : undefined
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
            remember(undefined)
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
            placeholder={tr('搜索实体或编号前缀')}
            aria-label={tr('搜索实体')}
            value={query}
            onChange={(e) => filter(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter' && results.length === 1) {
                e.preventDefault()
                openResult(results[0].id, 0)
              } else if (e.key === 'Escape') {
                filter('')
                kind('')
              }
            }}
          />
        </label>
        <select aria-label={tr('实体类型')} value={type} onChange={(e) => kind(e.target.value)}>
          <option value="">
            {tr('所有实体')} · {sorted.length}
          </option>
          {(review.size > 0 || type === 'review') && (
            <option value="review">
              {tr('待治理')} · {review.size}
            </option>
          )}
          {[...new Set(sorted.map((n) => n.type))].map((t) => (
            <option value={t} key={t}>
              {tr(names[t])}
            </option>
          ))}
        </select>
        <SignalSwitch compact />
        <button className="btn primary" onClick={() => edit({ entity: 'nodes' })}>
          <Plus size={15} />
          {tr('新建实体')}
        </button>
      </div>
      {path.length > 0 && !selected && <p role="status">{tr('所选实体已不在图中，已显示当前中心。')}</p>}
      {data.truncated && <p role="status">{tr('图谱已达到显示上限，仅展示部分自动关系。')}</p>}
      <div
        className="ks-body panel"
        onPointerMove={(e) => e.pointerType !== 'touch' && preview(e.currentTarget, e.target)}
        onPointerLeave={(e) => preview(e.currentTarget)}
        onFocus={(e) => preview(e.currentTarget, e.target)}
        onBlur={(e) => preview(e.currentTarget)}
        onClickCapture={(e) => preview(e.currentTarget)}
        onKeyDownCapture={(e) => {
          if (e.key === 'Enter' || e.key === ' ') preview(e.currentTarget)
        }}
      >
        {focus && <Constellation network={network} focus={focus} choose={choose} />}
        <aside ref={aside}>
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
              {!results.length && <p role="status">{tr('没有符合条件的实体，请更换关键词或清空筛选。')}</p>}
              {results.map((n, index) => (
                <button
                  key={n.id}
                  className="ks-item"
                  data-ks-node={n.id}
                  onClick={() => openResult(n.id, index)}
                >
                  <span>
                    {n.name}
                    <small>
                      {tr(names[n.type])} · {tr(origins[n.source])}
                      {n.identifier && <> · {n.identifier.prefix}</>}
                      {review.has(n.id) && <em className="ks-review">{tr(review.get(n.id)!)}</em>}
                    </small>
                  </span>
                  <ArrowRight size={14} />
                </button>
              ))}
            </>
          ) : focus ? (
            <>
              {lastList &&
                (remaining.length ? (
                  <div className="ks-return">
                    <button type="button" onClick={returnToList}>
                      <ArrowLeft size={14} aria-hidden />
                      {tr(lastList.type === 'review' ? '返回待治理' : '返回搜索结果')} · {remaining.length}
                    </button>
                    {next && next.id !== focus.id && (
                      <button
                        type="button"
                        title={next.name}
                        onClick={() => {
                          remember({ ...lastList, id: next.id, index: remaining.indexOf(next) })
                          choose(next.id)
                        }}
                      >
                        {tr('下一项')} <ArrowRight size={14} aria-hidden />
                      </button>
                    )}
                  </div>
                ) : (
                  lastList.type === 'review' && <p role="status">{tr('当前筛选下已无待治理实体。')}</p>
                ))}
              <div className="ks-row">
                <span className="tag ks-kind" style={{ color: tone(focus) }}>
                  {tr(names[focus.type])}
                </span>
                <small>{tr(origins[focus.source])}</small>
                {review.has(focus.id) ? (
                  <small className="ks-review">{tr(review.get(focus.id)!)}</small>
                ) : (
                  focus.status && <small>{tr(statuses[focus.status])}</small>
                )}
                <div className="space" />
                {buttons(focus)}
              </div>
              <h2 key={focus.id} aria-live="polite">
                {focus.name}
              </h2>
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
              {focus.description && focus.source !== 'rule' && <p>{focus.description}</p>}
              {focus.identifier && (
                <p className="ks-pattern">
                  {tr(identifierLabels[focus.identifier.kind])} ·{' '}
                  <code>{identifierPattern(focus.identifier)}</code>
                </p>
              )}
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
                    <button className="ks-item ks-relation" data-ks-node={n.id} onClick={() => choose(n.id)}>
                      <i style={{ color: tone(n) }} aria-hidden="true" />
                      <span>
                        <small>
                          {out ? <ArrowRight size={12} /> : <ArrowUpLeft size={12} />}
                          {tr(rel[e.type])} · {tr(names[n.type])}
                        </small>
                        {n.name}
                        {e.description && <small>{e.description}</small>}
                      </span>
                      <ArrowRight size={13} aria-hidden="true" />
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
            if (id) {
              if (action.entity === 'nodes' && !action.current) remember(undefined)
              choose(id)
            } else if (lastList) {
              returnToList()
              trail(path.filter((value) => value !== focus?.id))
            } else trail([])
            edit(undefined)
          }}
        />
      )}
      {draft && draftId && draftId === draft.entityId && (
        <Modal className="signal-dialog" title={tr('草稿') + ' · ' + draft.title} onClose={() => read('')}>
          <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{draft.content}</div>
        </Modal>
      )}
    </section>
  )
}
