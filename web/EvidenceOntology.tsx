import { ButtonGroup } from './ButtonGroup'
import {
  EntityPicker,
  OverrideDialog,
  describe,
  labels,
  statusLabel,
  type ReviewProps,
  type ReviewTarget,
  type Action,
  type NodeMap,
} from './EvidenceOverride'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleOff,
  Columns2,
  FileUp,
  GitFork,
  RefreshCw,
  Search,
  Sparkle,
  Tags,
  Undo2,
} from 'lucide-react'
import type { EvidenceReport, Sample } from '../evidence'
import {
  changedDocument,
  sourceTurn,
  effectiveTag,
  needsTagReview,
  tagKey,
  hydrateTagReport,
  type ReviewedTags,
  type TagGroup,
  type TagOverride,
  type TagReport,
} from '../evidenceOntology'
import { splitEvidenceTags } from '../evidenceTags'
import type { OntologyNode } from '../ontology'
import { seedVisitState, useVisitState } from './navigation'
import { pinEvidenceRuns, resolveTurnAnchor, turnAnchor, type TurnAnchor } from './evidenceReturn'
import { api, ApiError, format, toast, type PageProps } from './ui'
import { useT } from './i18n'
import { EvidenceDocument } from './EvidenceDocument'
import { DocumentChecks } from './EvidenceDocumentChecks'
import { sampleTitle } from './EvidenceReport'
import { ontologyPath, reviewMessage, writeReview } from './evidenceReview'
import './evidence-ontology.css'

type Props = Pick<PageProps, 'go'> & {
  tagVersion: number
  report: EvidenceReport
  refresh: () => void
  onImport: () => void
  node: string
  filterNode: (node: OntologyNode | undefined) => void
}
const pageSize = 60
type TagReturn = { anchor: TurnAnchor; group?: string; search: string; limit: number }
const key = (g: TagGroup) => JSON.stringify([g.run, g.label])
const pending = (g: TagGroup | TagOverride) => g.status !== 'confirmed' && g.status !== 'ignored'
const statusIcons = {
  confirmed: CircleCheck,
  ignored: CircleOff,
  stale: CircleAlert,
  suggested: Sparkle,
  ambiguous: GitFork,
  unmatched: CircleDashed,
}
function ReviewBadge({ group }: { group: TagGroup }) {
  const tr = useT()
  const Icon = statusIcons[group.status]
  return (
    <span className="tag eo-state" data-state={group.status}>
      <Icon size={12} aria-hidden="true" />
      {tr(statusLabel(group))}
    </span>
  )
}

const stateKey = (a: string, b?: string) => 'ev.ontology.' + JSON.stringify([a, b]) + '.'
export function focusEntitySamples(a: string, b?: string) {
  seedVisitState(stateKey(a, b) + 'compare', true)
}
export function focusChangedSamples(a: string, b: string | undefined, run: string) {
  const prefix = stateKey(a, b)
  const fields = {
    compare: false,
    query: '',
    side: b ? run : '',
    group: '',
    filter: 'changes',
    exceptions: false,
    conflicts: false,
    increments: false,
  }
  for (const [field, value] of Object.entries(fields)) seedVisitState(prefix + field, value)
}
export function EvidenceOntology(props: Props) {
  const { report, refresh } = props
  const tr = useT()
  const [data, setData] = useState<TagReport>()
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const [reload, read] = useState(0)
  const request = useRef<AbortController | null>(null)
  const run = report.run.run,
    other = report.other?.run
  useEffect(() => fail(''), [props.tagVersion])
  useEffect(() => {
    const c = new AbortController()
    const q = new URLSearchParams(other ? { run, other } : { run })
    q.set('view', 'reviewed')
    api<ReviewedTags>(
      ontologyPath + '?' + q,
      undefined,
      'GET',
      AbortSignal.any([c.signal, AbortSignal.timeout(15000)]),
    )
      .then((res) => {
        if (!c.signal.aborted) setData(hydrateTagReport(res, report))
      })
      .catch((err) => {
        if (!c.signal.aborted) {
          setData(undefined)
          fail(err.message)
        }
      })
    return () => {
      c.abort()
      request.current?.abort()
    }
  }, [run, other, reload, props.tagVersion])
  function load(reason = '') {
    fail(reason)
    setData(undefined)
    read((v) => v + 1)
  }
  const stale =
    data && (data.runRevision !== report.run.revision || data.otherRevision !== report.other?.revision)
  async function save(g: TagGroup, action: Action, n?: OntologyNode, sampleId?: string, filterId?: string) {
    if (!data || busy || stale || request.current || (action === 'confirm' && !n?.revision)) return false
    const c = (request.current = new AbortController())
    lock(true)
    fail('')
    try {
      const version = g.run === run ? report.run.revision : report.other?.revision
      if (!version) return false
      const next = await writeReview(
        g,
        version,
        action,
        n,
        sampleId,
        c.signal,
        'group',
        sampleId ? filterId : undefined,
      )
      if (c.signal.aborted) return false
      setData({ ...data, groups: data.groups.map((item) => (item === g ? next : item)) })
      toast(reviewMessage(g, action, next, sampleId))
      return true
    } catch (err) {
      if (c.signal.aborted) return false
      if (err instanceof ApiError && err.status === 409) load('数据已变更，未提交本次操作。请核对最新状态。')
      else if (sampleId) throw err
      else fail(err instanceof Error ? err.message : '操作失败')
      return false
    } finally {
      if (!c.signal.aborted) {
        request.current = null
        lock(false)
      }
    }
  }
  return (
    <div className="eo" aria-busy={busy}>
      {error && (
        <div className="eo-row eo-hint" role="alert">
          {tr(error)}
          <button className="btn sm" disabled={busy} onClick={() => load()}>
            {tr('重新读取')}
          </button>
        </div>
      )}
      {stale ? (
        <div className="eo-row eo-hint" role="alert">
          {tr('批次内容已更新，请刷新后再复核。')}
          <button className="btn sm" onClick={refresh}>
            {tr('刷新批次')}
          </button>
        </div>
      ) : data ? (
        <Workspace {...props} data={data} busy={busy} save={save} reload={() => load()} />
      ) : (
        !error && <p>{tr('正在读取评测数据…')}</p>
      )}
    </div>
  )
}

type WorkspaceProps = Props &
  Pick<ReviewProps, 'busy'> & {
    save: (...args: [...Parameters<ReviewProps['save']>, filterId?: string]) => Promise<boolean>
    data: TagReport
    reload: () => void
  }
function Workspace({ report, data, node, filterNode, go, onImport, busy, save, reload }: WorkspaceProps) {
  const tr = useT()
  const prefix = stateKey(report.run.id, report.other?.id)
  const [arrival] = useVisitState<{ run: string; revision: string; id: string; name: string } | undefined>(
    'ev.pendingDocument',
    undefined,
  )
  const document =
    arrival && !report.other && arrival.run === report.run.run && arrival.revision === report.run.revision
      ? arrival
      : undefined
  const [compare, show] = useVisitState(prefix + 'compare', !!node && !document)
  const [query, search] = useVisitState(prefix + 'query', '')
  const [savedFilter, setFilter] = useVisitState(prefix + 'filter', document ? 'document' : '')
  const filter = !document && savedFilter === 'document' ? '' : savedFilter
  const reviewing = filter === 'document' ? document : undefined
  const [side, setSide] = useVisitState(prefix + 'side', '')
  const [savedGroup, select] = useVisitState(prefix + 'group', '')
  const [back, consume] = useVisitState<TagReturn | undefined>('ev.tagReturn', undefined)
  // A first visible group can be active even when the user never clicked it.
  const selected = back?.group ?? savedGroup
  const [exceptions, onlyExceptions] = useVisitState(prefix + 'exceptions', false)
  const [increments, onlyIncrements] = useVisitState(prefix + 'increments', false)
  const [conflicts, onlyConflicts] = useVisitState(prefix + 'conflicts', false)
  const panel = useRef<HTMLDivElement>(null)
  const nodes = useMemo(() => new Map(data.nodes.map((n) => [n.id, n])), [data.nodes])
  function changeFilter(value: string) {
    if (value === 'document' && document) filterNode(nodes.get(document.id))
    else if (reviewing) filterNode(undefined)
    setFilter(value)
  }
  const rows = useMemo(() => buildRows(report, data.groups, nodes), [report, data.groups, nodes])
  const confirmed = useMemo(
    () => new Set(rows.flatMap(({ a, b }) => [...(a?.ids ?? []), ...(b?.ids ?? [])])),
    [rows],
  )
  // One sample may carry several changed tags. Count it once in the overview,
  // but once per affected label when describing a batch action.
  const incremental = useMemo(() => {
    const counts = new Map<TagGroup, number>()
    let total = 0
    for (const pair of rows)
      for (const row of [pair.a, pair.b]) {
        if (!row?.increments.length) continue
        total++
        for (const group of row.increments) counts.set(group, (counts.get(group) ?? 0) + 1)
      }
    return { counts, total }
  }, [rows])
  const counts = useMemo(() => {
    let todo = 0,
      done = 0,
      overrides = 0,
      stale = 0
    for (const group of data.groups) {
      if (pending(group)) todo++
      if (group.status === 'confirmed') done++
      if (group.overrides)
        for (const override of group.overrides) {
          overrides++
          if (override.status === 'stale') stale++
        }
    }
    return { todo, done, overrides, stale }
  }, [data.groups])
  const run = report.run.run
  const exceptionsOnly = filter === 'exceptions' || filter === 'exceptions-stale'
  const items = useMemo(() => {
    const needle = tagKey(query)
    if (!side && !filter && !needle) return data.groups
    return data.groups.filter((g) => {
      if (side && g.run !== side) return false
      if (needle && !g.label.toLowerCase().includes(needle)) return false
      if (filter === 'document') return !!reviewing && changedDocument(g, reviewing.id)
      if (filter === 'exceptions') return !!g.overrides?.length
      if (filter === 'exceptions-stale') return g.overrides?.some((o) => o.status === 'stale')
      if (filter === 'changes')
        return incremental.counts.has(g) || g.overrides?.some((o) => o.status === 'stale')
      if (filter === 'increment') return incremental.counts.has(g)
      return !filter || (filter === 'pending' ? pending(g) : g.status === filter)
    })
  }, [data.groups, query, side, filter, incremental, reviewing])
  const position = useMemo(
    () =>
      selected
        ? Math.max(
            0,
            items.findIndex((g) => key(g) === selected),
          )
        : 0,
    [items, selected],
  )
  const current = items[position]
  const start = position - (position % pageSize)
  const locate = (id: string) => {
    go('knowledge', undefined, 'ontology')
    seedVisitState('kb.star.history', [id])
  }
  const visible = rows.filter(({ a, b, conflict }) => {
    if (compare)
      return (
        (!node || a?.ids.has(node) || b?.ids.has(node)) &&
        (!conflicts || conflict) &&
        (!increments || a?.increments.length || b?.increments.length) &&
        (!exceptions || a?.exceptions.length || b?.exceptions.length)
      )
    if (!current) return false
    const target = current.run === run ? a : b
    if (reviewing) {
      if (!target?.groups.includes(current)) return false
      const tag = effectiveTag(current, target.sample.id)
      return tag.documentChanged && tag.nodeId === reviewing.id
    }
    if (filter === 'changes')
      return (
        target?.increments.includes(current) ||
        target?.exceptions.some(({ group, value }) => group === current && value.status === 'stale')
      )
    if (filter === 'increment') return target?.increments.includes(current)
    if (exceptionsOnly)
      return target?.exceptions.some(
        ({ group, value }) =>
          group === current && (filter !== 'exceptions-stale' || value.status === 'stale'),
      )
    return target?.groups.includes(current)
  })
  // Manual pairing and tag reviews can change without updating the batch.
  // Resolve against the freshly read groups before enabling any editor.
  const lost =
    back &&
    (!resolveTurnAnchor(report, back.anchor) ||
      (compare ? !!back.group : !current || key(current) !== back.group) ||
      !visible.some((pair) => pair[back.anchor.side]?.sample.id === back.anchor.sampleId))
  const notice = useRef<HTMLButtonElement>(null)
  const [unavailable, warn] = useState(false)
  useLayoutEffect(() => {
    if (!back) return
    if (lost) {
      warn(true)
      notice.current?.focus()
    } else if (back.group) select(back.group)
    // Do not replay an old search or steal focus on a later, unrelated visit.
    consume(undefined)
  }, [back, lost])
  if (lost || unavailable)
    return (
      <div className="eo-row eo-hint" role="alert">
        {tr('批次、配对或标签状态已变化，无法按原筛选定位样本。')}
        <button className="btn sm" ref={notice} onClick={() => warn(false)}>
          {tr('查看当前标签')}
        </button>
      </div>
    )
  if (!data.groups.length)
    return (
      <div className="eo-empty">
        <Tags size={24} />
        <b>{tr('当前批次没有本体标签')}</b>
        <p>{tr('导入时将来源列映射到「本体标签」，再逐个确认标签所指的实体。')}</p>
        <button className="btn sm" onClick={onImport}>
          <FileUp size={14} />
          {tr('导入数据')}
        </button>
      </div>
    )
  return (
    <>
      <div className="eo-row eo-top">
        <ButtonGroup variant="segment" className="eo-row eo-switch">
          <button
            aria-pressed={!compare}
            onClick={() => {
              if (!reviewing) filterNode(undefined)
              show(false)
            }}
          >
            <Tags size={14} aria-hidden="true" />
            {tr('标签复核')}
          </button>
          <button aria-pressed={compare} onClick={() => show(true)}>
            <Columns2 size={14} aria-hidden="true" />
            {tr('样本对照')}
          </button>
        </ButtonGroup>
        <small className="eo-summary">
          {data.groups.length} {tr('个批次标签')} · {tr('待处理')} {counts.todo} · {tr('已确认')}{' '}
          {counts.done}
          {!!incremental.total && (
            <>
              {' '}
              · {tr('增量待复核')} {incremental.total} {tr('条样本')}
            </>
          )}
          {!!counts.overrides && (
            <>
              {' '}
              · {tr('样本例外')} {counts.overrides}
            </>
          )}
          {!!counts.stale && (
            <>
              {' '}
              · {tr('待复核例外')} {counts.stale}
            </>
          )}
        </small>
        <button
          className="icon-btn"
          disabled={busy}
          title={tr('刷新标签')}
          aria-label={tr('刷新标签')}
          onClick={reload}
        >
          <RefreshCw size={15} />
        </button>
      </div>
      {!compare && reviewing && (
        <div className="eo-row eo-hint">
          <strong>
            {tr('文档改版待复核')} · {nodes.get(reviewing.id)?.name ?? reviewing.name} · #
            {reviewing.id.slice(-8)}
          </strong>
          {node === reviewing.id && <span>{tr('规则对比仍按已确认的实体筛选。')}</span>}
        </div>
      )}
      {data.truncated && <p className="eo-hint">{tr('本体列表已截断，没有候选不代表实体不存在。')}</p>}
      {compare ? (
        <>
          <div className="eo-row eo-options">
            <select
              value={node}
              aria-label={tr('按确认实体筛选')}
              onChange={(e) => filterNode(nodes.get(e.target.value))}
            >
              <option value="">{tr('全部样本')}</option>
              {node && !confirmed.has(node) && <option value={node}>{tr('当前实体没有确认记录')}</option>}
              {[...confirmed].map((id) => (
                <option key={id} value={id}>
                  {describe(nodes.get(id)!, tr)}
                </option>
              ))}
            </select>
            {confirmed.has(node) && (
              <button className="ev-link" onClick={() => locate(node)}>
                {tr('查看本体')}
                <ArrowUpRight size={13} />
              </button>
            )}
            <button className="btn sm" aria-pressed={exceptions} onClick={() => onlyExceptions(!exceptions)}>
              {tr('仅看例外')}
            </button>
            {(increments || !!incremental.total) && (
              <button
                className="btn sm"
                aria-pressed={increments}
                onClick={() => {
                  onlyIncrements(!increments)
                  onlyConflicts(false)
                }}
              >
                {tr('仅看增量')}
              </button>
            )}
            {report.other && (
              <button
                className="btn sm"
                aria-pressed={conflicts}
                onClick={() => {
                  onlyConflicts(!conflicts)
                  onlyIncrements(false)
                }}
              >
                {tr('仅看实体冲突')} ·{' '}
                {
                  rows.filter(
                    (r) =>
                      r.conflict &&
                      (!node || r.a?.ids.has(node) || r.b?.ids.has(node)) &&
                      (!exceptions || r.a?.exceptions.length || r.b?.exceptions.length),
                  ).length
                }
              </button>
            )}
          </div>
          <p>
            {tr(
              '按已确认的实体 ID 对照。同名不自动关联，未配对、未完成复核或任一侧缺少确认实体时不判定冲突。',
            )}
          </p>
          <Samples
            entity={node}
            key={JSON.stringify([node, conflicts, exceptions, increments])}
            back={back}
            busy={busy}
            save={(g, action, n, id) => save(g, action, n, id, node)}
            rows={visible}
            go={go}
            report={report}
            nodes={nodes}
          />
        </>
      ) : (
        <div className="eo-grid">
          <div className="eo-list">
            <label>
              <Search size={14} />
              <input
                type="search"
                aria-label={tr('搜索导入标签')}
                placeholder={tr('搜索导入标签')}
                value={query}
                onChange={(e) => search(e.target.value)}
              />
            </label>
            <div className="eo-row">
              {report.other && (
                <select
                  value={side}
                  aria-label={tr('标签所属批次')}
                  onChange={(e) => setSide(e.target.value)}
                >
                  <option value="">A + B</option>
                  <option value={run}>A</option>
                  <option value={report.other.run}>B</option>
                </select>
              )}
              <select
                value={filter}
                aria-label={tr('标签复核状态')}
                onChange={(e) => changeFilter(e.target.value)}
              >
                <option value="">{tr('全部状态')}</option>
                {document && <option value="document">{tr('文档改版待复核')}</option>}
                <option value="pending">{tr('待处理')}</option>
                <option value="changes">{tr('增量与待复核例外')}</option>
                <option value="increment">{tr('增量待复核')}</option>
                <option value="exceptions">{tr('含样本例外')}</option>
                <option value="exceptions-stale">{tr('待复核例外')}</option>
                {Object.entries(labels).map(([status, title]) => (
                  <option key={status} value={status}>
                    {tr(title)}
                  </option>
                ))}
              </select>
            </div>
            {items.length > pageSize && (
              <div className="eo-row eo-pager">
                <button
                  className="btn sm"
                  disabled={!start}
                  onClick={() => select(key(items[start - pageSize]))}
                >
                  {tr('上一页')}
                </button>
                <small>
                  {start + 1}–{Math.min(items.length, start + pageSize)} / {items.length}
                </small>
                <button
                  className="btn sm"
                  disabled={start + pageSize >= items.length}
                  onClick={() => select(key(items[start + pageSize]))}
                >
                  {tr('下一页')}
                </button>
              </div>
            )}
            <div className="eo-scroll" key={JSON.stringify([start, side, filter, query])}>
              {items.slice(start, start + pageSize).map((g) => (
                <button
                  className="eo-item"
                  key={key(g)}
                  aria-pressed={g === current}
                  onClick={() => {
                    select(key(g))
                    if (panel.current?.parentElement && panel.current.parentElement.clientWidth < 740)
                      panel.current.scrollIntoView({ block: 'start' })
                  }}
                >
                  <b className={g.run === run ? 'eo-a' : 'eo-b'}>{g.run === run ? 'A' : 'B'}</b>
                  <span>
                    <strong>{g.label}</strong>
                    <small>
                      <ReviewBadge group={g} /> · {g.sampleIds.length} {tr('条样本')}
                      {incremental.counts.has(g) && (
                        <span className="eo-count">
                          {tr('增量待复核')} {incremental.counts.get(g)}
                        </span>
                      )}
                      {!!g.overrides?.length && (
                        <>
                          {' '}
                          · {tr('样本例外')} {g.overrides.length}
                        </>
                      )}
                    </small>
                  </span>
                  <ChevronRight size={14} />
                </button>
              ))}
            </div>
          </div>
          <div className="eo-detail" ref={panel}>
            {current ? (
              <>
                {reviewing && !(current.documentChanged && current.nodeId === reviewing.id) ? (
                  <div className="eo-editor">
                    <h3>{current.label}</h3>
                    <p>{tr('仅样本例外需要复核，请在下方逐条处理。')}</p>
                  </div>
                ) : (
                  <Editor
                    key={JSON.stringify([
                      key(current),
                      current.nodeId,
                      current.status,
                      current.nodeId && nodes.get(current.nodeId)?.revision,
                    ])}
                    group={current}
                    incrementCount={incremental.counts.get(current) ?? 0}
                    incremental={filter === 'increment'}
                    toggleIncrement={() => {
                      select(key(current))
                      setFilter(filter === 'increment' ? '' : 'increment')
                    }}
                    nodes={nodes}
                    save={save}
                    busy={busy}
                    locate={locate}
                  />
                )}
                <div className="eo-row">
                  <strong>
                    {tr(
                      filter === 'changes'
                        ? '增量与待复核例外'
                        : filter === 'increment'
                          ? '增量待复核'
                          : exceptionsOnly
                            ? '样本例外'
                            : '受影响样本',
                    )}{' '}
                    · {visible.length}
                  </strong>
                  {reviewing &&
                    current.revision &&
                    nodes.get(reviewing.id)?.revision &&
                    visible.length > 0 && (
                      <DocumentChecks
                        key={JSON.stringify([
                          current.revision,
                          reviewing.id,
                          nodes.get(reviewing.id)?.revision,
                        ])}
                        disabled={busy}
                        node={nodes.get(reviewing.id)!}
                        run={report.run}
                        label={current.label}
                        revision={current.revision}
                        samples={visible.map(({ a }) => a!.sample)}
                        reload={reload}
                      />
                    )}
                </div>
                <Samples
                  back={back}
                  busy={busy}
                  save={save}
                  focus={current}
                  restrictToFocus={!!reviewing}
                  key={JSON.stringify([key(current), filter])}
                  rows={visible}
                  go={go}
                  report={report}
                  nodes={nodes}
                />
              </>
            ) : (
              <div className="eo-empty">
                <p>
                  {tr(
                    reviewing && !nodes.has(reviewing.id)
                      ? '文档不在当前目录中，请返回知识星图重新选择。'
                      : reviewing && !query
                        ? '此文档暂无待复核标签。'
                        : '没有符合条件的标签',
                  )}
                </p>
                <button
                  className="btn sm"
                  onClick={() => {
                    search('')
                    setSide('')
                    changeFilter('')
                  }}
                >
                  {tr('清空筛选')}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}

function Editor({
  group: g,
  incrementCount,
  incremental,
  toggleIncrement,
  nodes,
  save,
  busy,
  locate,
}: Pick<WorkspaceProps, 'save' | 'busy'> & {
  group: TagGroup
  incrementCount: number
  incremental: boolean
  toggleIncrement: () => void
  nodes: NodeMap
  locate: (id: string) => void
}) {
  const tr = useT()
  const [id, choose] = useState(g.status === 'suggested' ? (g.candidates[0] ?? '') : '')
  const selected = nodes.get(id)
  const outdated = g.documentChanged && g.nodeId && nodes.get(g.nodeId)
  const linked = g.status === 'confirmed' && g.nodeId ? nodes.get(g.nodeId) : undefined
  const preview = linked ?? selected
  return (
    <div className="eo-editor" data-state={g.status}>
      <div className="eo-row" role="status">
        <h3>{g.label}</h3>
        <ReviewBadge group={g} />
      </div>
      <small>
        {tr('批次')} · {g.run}
        {g.by && ' · ' + g.by}
        {g.at && ' · ' + format(g.at)}
      </small>
      {linked ? (
        <div className="eo-row">
          {!!incrementCount && <small>{tr('批次默认值')}</small>}
          <strong>{describe(linked, tr)}</strong>
          <button className="ev-link" onClick={() => locate(linked.id)}>
            {tr('查看本体')}
            <ArrowUpRight size={13} />
          </button>
        </div>
      ) : g.status === 'ignored' ? (
        <p>{tr('跟随批次的样本将忽略此标签。')}</p>
      ) : (
        <>
          {!outdated && (
            <p>
              {tr(
                g.status === 'stale'
                  ? '原映射已失效，请重新核对实体。'
                  : g.status === 'ambiguous'
                    ? g.candidates.length > 1
                      ? '找到多个同名实体，请核对类型、来源和 ID。'
                      : '候选信息不完整，请核对类型、来源和 ID。'
                    : g.status === 'unmatched'
                      ? '未找到同名候选，可搜索并指定现有实体。'
                      : '同名仅作建议，需人工确认。',
              )}
            </p>
          )}
          {outdated && (
            <EvidenceDocument key={outdated.revision} node={outdated} choose={choose} busy={busy} />
          )}
          <EntityPicker group={g} nodes={nodes} id={id} choose={choose} />
          {selected && (
            <div className="eo-row">
              <span>{describe(selected, tr)}</span>
              <button className="ev-link" onClick={() => locate(selected.id)}>
                {tr('查看本体')}
                <ArrowUpRight size={13} />
              </button>
            </div>
          )}
        </>
      )}
      {!outdated && preview?.type === 'document' && (
        <EvidenceDocument key={preview.revision} node={preview} />
      )}
      {!!incrementCount && (linked || g.status === 'ignored') && (
        <div className="eo-increment">
          <strong>
            {tr('增量待复核')} · {incrementCount} {tr('条样本')}
          </strong>
          <p>
            {tr(
              g.status === 'ignored'
                ? '这些新增或变更的样本尚未忽略此标签。确认后将按批次默认值忽略，保留所有样本例外。'
                : '这些新增或变更的样本尚未关联此实体。确认后将应用批次默认值，保留所有样本例外。',
            )}
          </p>
          <div className="eo-row">
            <button className="btn sm" disabled={busy} onClick={toggleIncrement}>
              {tr(incremental ? '查看全部样本' : '查看增量样本')}
            </button>
            <button
              className="btn sm primary"
              disabled={busy || (!!linked && !linked.revision)}
              onClick={(e) => {
                if (e.detail <= 1) void save(g, linked ? 'confirm' : 'ignore', linked)
              }}
            >
              <Check size={14} />
              {tr('按默认值确认增量')}
            </button>
          </div>
        </div>
      )}
      <div className="eo-row">
        {!linked && g.status !== 'ignored' && (
          <>
            <button
              className="btn sm primary"
              disabled={busy || !selected?.revision}
              onClick={() => save(g, 'confirm', selected)}
            >
              <Check size={14} />
              {tr('确认映射')}
            </button>
            <button className="btn sm" disabled={busy} onClick={() => save(g, 'ignore')}>
              {tr('忽略标签')}
            </button>
          </>
        )}
        {(linked || g.status === 'ignored' || g.status === 'stale') && (
          <button className="btn sm" disabled={busy} onClick={() => save(g, 'reset')}>
            <Undo2 size={14} />
            {tr('撤销处置')}
          </button>
        )}
      </div>
      <small>
        {tr('批次默认值只应用于没有例外处置的样本，不改写原始数据。')}
        {!!g.overrides?.length && (
          <>
            {' '}
            {tr('样本例外')} {g.overrides.length} · {tr('待复核例外')}{' '}
            {g.overrides.filter((o) => o.status === 'stale').length}
          </>
        )}
      </small>
    </div>
  )
}

function buildRows(report: EvidenceReport, groups: TagGroup[], nodes: NodeMap) {
  function index(run: string | undefined, samples: Sample[]) {
    const bySample = new Map<string, TagGroup[]>()
    for (const g of groups)
      if (g.run === run)
        for (const id of g.sampleIds) {
          const item = bySample.get(id) ?? []
          item.push(g)
          bySample.set(id, item)
        }
    return new Map(
      samples.map((sample) => {
        const tags = splitEvidenceTags(sample.data.ontologyTags)
        const assigned = bySample.get(sample.id) ?? []
        const effective = assigned.map((g) => effectiveTag(g, sample.id))
        const increments = assigned.filter((g) => needsTagReview(g, sample.id))
        const exceptions = effective.flatMap((value, i) =>
          'sampleId' in value ? [{ group: assigned[i], value }] : [],
        )
        const ids = new Set(
          effective.flatMap((g) =>
            g.status === 'confirmed' && g.nodeId && nodes.has(g.nodeId) ? [g.nodeId] : [],
          ),
        )
        const unresolved =
          assigned.length !== tags.length ||
          effective.some((g) => pending(g) || (g.status === 'confirmed' && !nodes.has(g.nodeId ?? '')))
        return [sample.id, { sample, tags, groups: assigned, ids, unresolved, exceptions, increments }]
      }),
    )
  }
  const a = index(report.run.run, report.a),
    b = index(report.other?.run, report.b)
  const partners = new Map(report.matches.map((m) => [m.a, m.b]))
  const linked = new Set(partners.values())
  type Item = ReturnType<typeof a.get>
  function pair(a: Item, b: Item) {
    const comparable = !!(a && b && a.ids.size && b.ids.size && !a.unresolved && !b.unresolved)
    const conflict = !!(
      comparable &&
      a &&
      b &&
      (a.ids.size !== b.ids.size || [...a.ids].some((id) => !b.ids.has(id)))
    )
    const status =
      !a || !b
        ? '未配对'
        : a.unresolved || b.unresolved
          ? '待复核'
          : !comparable
            ? '确认依据不足'
            : conflict
              ? '实体冲突'
              : '实体一致'
    return { a, b, status, conflict }
  }
  return [
    ...[...a.values()].map((row) => pair(row, b.get(partners.get(row.sample.id) ?? ''))),
    ...[...b.values()].filter((row) => !linked.has(row.sample.id)).map((row) => pair(undefined, row)),
  ]
}

function Samples({
  restrictToFocus,
  entity,
  rows,
  go,
  report,
  back,
  nodes,
  busy,
  save,
  focus,
}: ReviewProps & {
  restrictToFocus?: boolean
  entity?: string
  focus?: TagGroup
  back?: TagReturn
  rows: ReturnType<typeof buildRows>
  go: Props['go']
  report: EvidenceReport
}) {
  const tr = useT()
  const [review, open] = useState<ReviewTarget>()
  const paired = !!report.other
  const [search, setSearch] = useState(back?.search ?? '')
  const matches = useMemo(() => {
    const needle = tagKey(search)
    if (!needle) return rows
    return rows.filter(({ a, b }) =>
      [a, b].some((row) => {
        if (!row) return false
        const { id, data } = row.sample
        return [
          id,
          data.sampleId,
          data.audioId,
          data.sessionId,
          data.turnId,
          data.traceId,
          data.userText,
          data.reference,
          data.transcript,
          data.reply,
          data.ontologyTags,
        ].some((text) => text && tagKey(text).includes(needle))
      }),
    )
  }, [search, rows])
  const [limit, more] = useState(() => {
    if (!back) return 12
    const index = matches.findIndex((pair) => pair[back.anchor.side]?.sample.id === back.anchor.sampleId)
    return Math.max(back.limit, 12 * Math.ceil((index + 1) / 12))
  })
  const trigger = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const button = trigger.current
    if (!button) return
    const frame = requestAnimationFrame(() => {
      if (!button.isConnected) return
      button.focus({ preventScroll: true })
      button.scrollIntoView({ block: 'center' })
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  function inspect(sample: Sample, side: 'a' | 'b') {
    const anchor = turnAnchor(report, side, sample)
    if (!anchor) return
    const point: TagReturn = { anchor, group: focus && key(focus), search, limit }
    seedVisitState('ev.runs', pinEvidenceRuns(report))
    seedVisitState('ev.tagReturn', point)
    go('quality', anchor.turnId, 'metrics')
  }
  type Row = NonNullable<(typeof rows)[number]['a']>
  // The quick action and the original review action share all scope guards.
  // A paired comparison can display an uneditable peer, and document review
  // permits changes only to the originating label.
  function reviewable(row: Row) {
    if (entity && !row.ids.has(entity)) return []
    if (restrictToFocus && focus) return row.groups.includes(focus) ? [focus] : []
    return row.groups
  }
  function reviewSample(row: Row, side: number, tag?: TagGroup) {
    const groups = reviewable(row)
    if (busy || !groups.length || (tag && !groups.includes(tag))) return
    open({
      sample: row.sample,
      runRevision: (side ? report.other! : report.run).revision,
      side: side ? 'B' : 'A',
      groups,
      initial:
        tag ??
        (focus && groups.includes(focus)
          ? focus
          : (row.increments[0] ??
            row.exceptions.find((x) => x.value.status === 'stale')?.group ??
            row.exceptions[0]?.group ??
            groups[0])),
    })
  }
  function tagButtons(row: Row, side: number) {
    if (!row.tags.length) return '—'
    // Resolve just the rendered sample, at most twelve tags. Preserve the
    // imported spelling even when the batch key uses another case.
    const editable = reviewable(row)
    const groups = new Map(row.groups.map((group) => [tagKey(group.label), group]))
    return row.tags.map((label) => {
      const group = groups.get(tagKey(label))
      const state = group && effectiveTag(group, row.sample.id).status
      if (!group || !state || !editable.includes(group))
        return (
          <span key={label} className="eo-chip" data-state={state}>
            {label}
          </span>
        )
      return (
        <button
          key={label}
          type="button"
          className="eo-chip"
          data-state={state}
          aria-haspopup="dialog"
          aria-label={[tr('导入标签'), label, tr(labels[state])].join(' · ')}
          title={[tr('单样本复核'), label, tr(labels[state])].join(' · ')}
          disabled={busy}
          onClick={() => reviewSample(row, side, group)}
        >
          {label}
        </button>
      )
    })
  }
  if (!rows.length) return <p>{tr('没有符合条件的样本')}</p>
  return (
    <div className="eo-pairs">
      {(rows.length > 12 || search) && (
        <div className="eo-row eo-find">
          <input
            type="search"
            value={search}
            aria-label={tr('搜索样本 ID、标签或对话')}
            placeholder={tr('搜索样本 ID、标签或对话')}
            onChange={(e) => {
              setSearch(e.target.value)
              more(12)
            }}
          />
          <small aria-live="polite">
            {matches.length} / {rows.length}
          </small>
        </div>
      )}
      {!matches.length && <p>{tr('没有符合条件的样本')}</p>}
      {matches.slice(0, limit).map(({ a, b, status, conflict }) => (
        <article className="eo-pair" key={JSON.stringify([a?.sample.id, b?.sample.id])}>
          {paired && (
            <div className="eo-row">
              <span className={'tag ' + (conflict ? 'orange' : status === '实体一致' ? 'green' : '')}>
                {tr(status)}
              </span>
            </div>
          )}
          <div className={'eo-sides' + (paired ? ' eo-both' : '')}>
            {(paired ? [a, b] : [a]).map((row, i) => (
              <div key={i}>
                <div className="eo-row">
                  <b className={i ? 'eo-b' : 'eo-a'}>{i ? 'B' : 'A'}</b>
                  {row ? <strong>{sampleTitle(row.sample)}</strong> : <small>—</small>}
                  {row && sourceTurn(row.sample) && (
                    <button
                      className="ev-link"
                      ref={
                        back?.anchor.side === (i ? 'b' : 'a') && back.anchor.sampleId === row.sample.id
                          ? trigger
                          : undefined
                      }
                      onClick={() => inspect(row.sample, i ? 'b' : 'a')}
                    >
                      {tr('查看原轮')} <ArrowUpRight size={12} />
                    </button>
                  )}
                </div>
                {row && (
                  <>
                    <p>
                      {row.sample.data.userText ||
                        row.sample.data.reference ||
                        row.sample.data.transcript ||
                        row.sample.data.reply ||
                        '—'}
                    </p>
                    <small className="eo-chips">
                      {tr('导入标签')} · {tagButtons(row, i)}
                    </small>
                    <small>
                      {tr('已确认实体')} ·{' '}
                      {[...row.ids].map((id) => describe(nodes.get(id)!, tr)).join(' / ') || '—'}
                    </small>
                    {row.increments.map((group) => (
                      <small key={group.label} className="eo-stale">
                        {tr('增量待复核')} · {group.label} · {tr('批次默认值尚未生效')}
                      </small>
                    ))}
                    {row.exceptions.map(({ group, value }) => (
                      <small
                        key={group.label}
                        className={value.status === 'stale' ? 'eo-stale' : 'eo-exception'}
                      >
                        {tr(value.status === 'stale' ? '待复核例外' : '样本例外')} · {group.label} ·{' '}
                        {tr(labels[value.status])}
                      </small>
                    ))}
                    {entity && !row.ids.has(entity) ? (
                      <small>{tr('仅供对照，清除实体筛选后可复核')}</small>
                    ) : (
                      !!reviewable(row).length && (
                        <button
                          className="ev-link eo-review"
                          disabled={busy}
                          onClick={() => reviewSample(row, i)}
                        >
                          {tr('单样本复核')}
                        </button>
                      )
                    )}
                  </>
                )}
              </div>
            ))}
          </div>
        </article>
      ))}
      {review && (
        <OverrideDialog
          target={review}
          nodes={nodes}
          save={save}
          busy={busy}
          onClose={() => open(undefined)}
        />
      )}
      {matches.length > limit && (
        <button className="btn sm" onClick={() => more(limit + 12)}>
          {tr('显示更多')} · {limit} / {matches.length}
        </button>
      )}
    </div>
  )
}
