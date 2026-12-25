import { useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, Tags, X } from 'lucide-react'
import { caseCauses, caseStatuses } from '../badcases'
import {
  citationVersion,
  citedTurns,
  liveCitation,
  type CitationVersion,
  indexCases,
  turnKey,
  type CaseKind,
  type CaseScope,
} from '../ruleCases'
import type { Ontology, OntologyNode } from '../ontology'
import { turnStatus, type Turn } from '../turns'
import { modelResult } from '../modelEvents'
import { useT } from './i18n'
import { api, format, Modal, type PageProps } from './ui'
import { useVisitState, seedVisitState, visit } from './navigation'
import { duration, messageText, ordered } from './turnView'
import './rule-cases.css'

const root = '/knowledge/ontology'
const kinds = {
  ontology: '本体标签',
  intent: '意图规则',
  capability: '执行能力',
  policy: '策略版本',
  prompt: '提示词版本',
  model: '模型调用',
}
const types = {
  category: '知识分类',
  intent: '意图',
  document: '知识文档',
  keyword: '关键词',
  capability: '能力',
  product: '产品',
  concept: '概念',
  process: '流程',
  organization: '组织',
  policy: '制度',
}
const versions = { all: '全部引用', current: '当前线上版本', historical: '历史版本', unknown: '版本未知' }
const reviews = { all: '全部状态', issue: 'Badcase', review: '已人工复核', pending: '未复核' }
const eligible = (t: Turn) =>
  !t.session.demo && !t.session.sandbox && !t.session.simulation && !t.input.streaming
type Pinned = Pick<CaseScope, 'kind' | 'key'> & { manual: boolean }
type Props = Pick<PageProps, 'state' | 'go'> & {
  turns: Turn[]
  scope: CaseScope
  setScope: (next: CaseScope | undefined) => void
}
export function RuleCases({ turns, scope, setScope, state, go }: Props) {
  const tr = useT()
  const [expanded, expand] = useState<string[]>([])
  const [snapshot, setSnapshot] = useState<{ data: Ontology; event?: string; citation?: string }>()
  const [version, setVersion] = useVisitState<'all' | CitationVersion>('case.version', 'all')
  const [review, setReview] = useVisitState<keyof typeof reviews>('case.review', 'all')
  const [attempt, reload] = useState(0)
  const [busy, lock] = useState(false)
  const [error, warn] = useState('')
  const [q, query] = useVisitState('case.query', '')
  const [pinned, pin] = useVisitState<Pinned[]>('case.pins', [])
  const [differences, filterDiff] = useVisitState('case.diff', false)
  const [manual, onlyManual] = useVisitState('case.confirmed', false)
  const [limit, more] = useVisitState('case.limit', 30)
  const [picked, pick] = useVisitState<string[]>('case.picked', [])
  const [editing, edit] = useState(scope.focus ?? '')
  const [tagQuery, search] = useState('')
  const [tag, choose] = useState('')
  const [added, markAdded] = useState('')
  const [compare, show] = useVisitState('case.compare', false)
  const lastChange = state.events.findLast((e) => e.type.startsWith('knowledge.'))?.id
  const { kind, key, citation } = scope
  const view = citation && JSON.stringify([key, citation.source, citation.ref, citation.liveRevision])
  const graph =
    citation && (snapshot?.event !== lastChange || snapshot?.citation !== view) ? undefined : snapshot?.data
  const setGraph = (data: Ontology) => setSnapshot({ data, event: lastChange, citation: view })
  useEffect(() => {
    const c = new AbortController()
    api<Ontology>(root, undefined, 'GET', AbortSignal.any([c.signal, AbortSignal.timeout(12000)]))
      .then((d) => {
        if (!c.signal.aborted) {
          setGraph(d)
          warn('')
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) warn(e.message)
      })
    return () => c.abort()
  }, [attempt, lastChange, view])
  const index = useMemo(() => indexCases(turns, graph), [turns, graph])
  const live = kind === 'ontology' ? liveCitation(index.nodes.get(key)) : undefined
  const citations = citation ? citedTurns(index, scope) : undefined
  const revisionText = (t: Turn) =>
    [...(citations?.get(t)?.keys() ?? [])]
      .map((r) => tr(versions[citationVersion(r, citation!.liveRevision)]) + (r ? ' · ' + r.slice(0, 8) : ''))
      .join(' ／ ')
  const passages = (t: Turn) =>
    [...(citations?.get(t) ?? [])]
      .flatMap(([r, texts]) => [...texts].map((text) => (r ? r.slice(0, 8) : tr('版本未知')) + ' · ' + text))
      .join('\n')
  const reply = (t: Turn) =>
    t.responses
      .filter((r) => r.role === 'assistant' || r.role === 'operator')
      .map(messageText)
      .join('\n')
  const reviewText = (t: Turn) =>
    t.issue
      ? 'Badcase · ' + tr(caseCauses[t.issue.cause]) + ' · ' + tr(caseStatuses[t.issue.status])
      : t.review
        ? tr('已人工复核') + ' · ' + t.review.by + ' · ' + format(t.review.at)
        : tr('未复核')
  const matchesVersion = (t: Turn, v: keyof typeof versions) =>
    v === 'all' ||
    [...(citations?.get(t)?.keys() ?? [])].some((r) => citationVersion(r, citation!.liveRevision) === v)
  const matchesReview = (t: Turn, r: keyof typeof reviews) =>
    r === 'all' ||
    (r === 'issue' ? !!t.issue : r === 'review' ? !!t.review && !t.issue : !t.review && !t.issue)
  const bucket = index.buckets[kind]
  const names = new Map<string, string>()
  const label = (n: OntologyNode) =>
    tr(types[n.type]) +
    ' · ' +
    n.name +
    (n.type === 'document' ? ' · ' + tr(n.source === 'platform' ? '平台知识' : '企业知识') : '')
  if (kind === 'ontology') for (const node of graph?.nodes ?? []) names.set(node.id, label(node))
  if (kind === 'intent') for (const rule of state.rules) names.set(rule.id, rule.name + ' · ' + rule.type)
  if (kind === 'capability') for (const cap of state.capabilities) names.set(cap.id, cap.name)
  if (kind === 'model') for (const m of state.models) names.set(m.id, m.name)
  function pinnedName(p: Pinned) {
    const node = p.kind === 'ontology' && index.nodes.get(p.key)
    if (node) return (p.manual ? tr('已标注') + ' · ' : '') + label(node)
    const name =
      p.kind === 'ontology'
        ? undefined
        : p.kind === 'capability'
          ? state.capabilities.find((c) => c.id === p.key)?.name
          : p.kind === 'intent'
            ? state.rules.find((r) => r.id === p.key)?.name
            : p.kind === 'model'
              ? state.models.find((m) => m.id === p.key)?.name
              : undefined
    return (p.manual ? tr('已标注') : tr(kinds[p.kind])) + ' · ' + (name ?? p.key)
  }
  const matchesManual = (t: Turn, nodeId: string) =>
    index.confirmed.get(turnKey(t))?.some((tag) => !nodeId || tag.nodeId === nodeId)
  const constraints = useMemo(
    () =>
      pinned.map(
        (p) =>
          new Set(
            (index.buckets[p.kind].get(p.key) ?? []).filter((t) => !p.manual || matchesManual(t, p.key)),
          ),
      ),
    [index, pinned],
  )
  const applies = (t: Turn) =>
    (!scope.agentId || t.session.agentId === scope.agentId) &&
    (!!citation || constraints.every((filter) => filter.has(t)))
  const manualTag = !citation && kind === 'ontology' && manual
  const counts = new Map(
    [...bucket].map(([id, items]) => [
      id,
      !constraints.length && !scope.agentId && !manualTag
        ? items.length
        : items.filter((t) => applies(t) && (!manualTag || matchesManual(t, id))).length,
    ]),
  )
  const options = [...new Set([...bucket.keys(), ...names.keys(), ...(key ? [key] : [])])].sort(
    (a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0),
  )
  const indexed = useMemo(
    () => (kind === 'ontology' ? undefined : new Set([...bucket.values()].flat())),
    [bucket, kind],
  )
  const selected = picked
    .flatMap((k) => index.byId.get(k) ?? [])
    .filter((t) => !citation || citations?.has(t))
  const needle = q.trim().toLowerCase()
  const textMatches = (text?: string) => text?.toLowerCase().includes(needle)
  const matchingRules = new Set(
    needle ? state.rules.filter((r) => textMatches(r.name) || textMatches(r.type)).map((r) => r.id) : [],
  )
  const matchingNodes = new Set(
    needle ? graph?.nodes.filter((n) => textMatches(n.name)).map((n) => n.id) : [],
  )
  const matching = (citation ? [...(citations?.keys() ?? [])] : key ? (bucket.get(key) ?? []) : turns).filter(
    (t) => {
      if (!key && indexed && !indexed.has(t)) return false
      if (!applies(t) || (manualTag && !matchesManual(t, key))) return false
      if (!needle) return true
      if (citation && textMatches(passages(t))) return true
      if (
        t.intents.some(
          (i) => textMatches(i.type) || textMatches(i.ruleId) || (i.ruleId && matchingRules.has(i.ruleId)),
        )
      )
        return true
      if (matchingNodes.size) {
        const id = turnKey(t)
        if (index.confirmed.get(id)?.some((v) => matchingNodes.has(v.nodeId))) return true
        if (!manualTag)
          for (const node of index.related.get(id) ?? []) if (matchingNodes.has(node)) return true
      }
      return [
        t.input.text,
        t.session.name,
        t.session.id,
        t.issue?.expected,
        ...t.responses.map((m) => m.text),
      ].some(textMatches)
    },
  )
  const byVersion = citation ? matching.filter((t) => matchesVersion(t, version)) : matching
  const rows = citation ? byVersion.filter((t) => matchesReview(t, review)) : matching
  const target = citation ? undefined : index.byId.get(editing)
  const confirmed = index.confirmed.get(editing) ?? []
  const candidates = (target ? (graph?.nodes ?? []) : [])
    .filter(
      (n) =>
        !confirmed.some((c) => c.nodeId === n.id) &&
        label(n).toLowerCase().includes(tagQuery.trim().toLowerCase()),
    )
    .sort(
      (a, b) =>
        Number(index.related.get(editing)?.has(b.id) ?? false) -
        Number(index.related.get(editing)?.has(a.id) ?? false),
    )
  function change(next: CaseScope) {
    if (citation || next.citation) {
      pick([])
      show(false)
      onlyManual(false)
      setVersion('all')
      setReview('all')
      query('')
    }
    more(30)
    setScope({ ...next, agentId: scope.agentId })
    edit('')
    search('')
    choose('')
  }
  async function save(remove?: string) {
    if (!target || busy) return
    lock(true)
    warn('')
    try {
      const result = await api<Ontology>(
        root + '/tags' + (remove ? '/' + remove : ''),
        remove ? undefined : { sessionId: target.session.id, messageId: target.input.id, nodeId: tag },
        remove ? 'DELETE' : 'POST',
        AbortSignal.timeout(12000),
      )
      setGraph(result)
      markAdded(remove ? '' : tag)
      choose('')
      search('')
    } catch (e) {
      warn(e instanceof Error ? e.message : '操作失败')
    } finally {
      lock(false)
    }
  }
  function tags(t: Turn) {
    const id = turnKey(t)
    const marked = index.confirmed.get(id) ?? []
    const automatic = [...(index.related.get(id) ?? [])]
    const count = expanded.includes(id) ? automatic.length : compare ? 12 : 4
    return (
      <div className="rc-tags">
        {marked.map((v) => (
          <button
            className="tag green"
            key={v.id}
            title={v.by + ' · ' + format(v.at)}
            onClick={() => {
              show(false)
              onlyManual(true)
              change({ kind: 'ontology', key: v.nodeId })
            }}
          >
            {tr('已标注')} · {label(index.nodes.get(v.nodeId)!)}
          </button>
        ))}
        {automatic.slice(0, count).map((nodeId) => (
          <button
            key={nodeId}
            className="tag"
            title={tr('当前本体推导') + ' · ' + label(index.nodes.get(nodeId)!)}
            onClick={() => {
              show(false)
              onlyManual(false)
              change({ kind: 'ontology', key: nodeId })
            }}
          >
            {label(index.nodes.get(nodeId)!)}
          </button>
        ))}
        {automatic.length > count && (
          <button
            className="ad-link"
            aria-label={tr('展开标签')}
            onClick={() => expand((ids) => [...ids, id])}
          >
            +{automatic.length - count}
          </button>
        )}
      </div>
    )
  }
  const open = (t: Turn) => go('quality', t.input.id, 'metrics')
  const fields: [string, (t: Turn) => string][] = [
    ['用户原话', (t) => messageText(t.input)],
    ['当时回复', (t) => t.responses.map(messageText).join('\n')],
    [
      '意图顺序',
      (t) =>
        ordered(t)
          .map((i) => i.type)
          .join(' → '),
    ],
    [
      '意图规则',
      (t) =>
        ordered(t)
          .map((i) => i.ruleId)
          .filter(Boolean)
          .join(' → '),
    ],
    [
      '模型调用',
      (t) =>
        t.events
          .filter(modelResult)
          .map((e) => e.data.model || e.data.modelId)
          .join(' → ') ||
        t.input.caseInfo?.model?.name ||
        '',
    ],
    ['预期意图', (t) => t.issue?.expected ?? ''],
    ['执行能力', (t) => t.jobs.map((j) => j.capabilityId).join(' → ')],
    ['处理状态', (t) => tr(turnStatus(t))],
    ['回复耗时', (t) => duration(t.latency)],
    ...(['prompt', 'policy'] as const).map((k): [string, (t: Turn) => string] => [
      kinds[k],
      (t) =>
        String(
          t.events.find((e) => e.type === 'message.received')?.data[k + 'Version'] ??
            t.input.caseInfo?.[k === 'prompt' ? 'promptVersion' : 'policyVersion'] ??
            '',
        ),
    ]),
  ]
  if (citation)
    fields.splice(
      1,
      1,
      ['当时回复', reply],
      ['实际引用版本', revisionText],
      ['知识查询结果', passages],
      ['人工复核', reviewText],
    )
  const comparing = compare && selected.length >= 2
  const signatures = selected.map((t) => {
    const id = turnKey(t)
    return JSON.stringify([
      (index.confirmed.get(id) ?? []).map((v) => v.nodeId).sort(),
      [...(index.related.get(id) ?? [])].sort(),
    ])
  })
  const showTags = !differences || new Set(signatures).size > 1
  const visible = comparing
    ? fields
        .map(([name, read]) => ({ name, values: selected.map(read) }))
        .filter((row) => !differences || new Set(row.values).size > 1)
    : []
  const canPin =
    !citation &&
    key &&
    pinned.length < 6 &&
    !pinned.some((p) => p.key === key && p.kind === kind && p.manual === manualTag)
  return (
    <Modal
      title={tr(comparing ? '案例对比' : citation ? '知识引用案例' : '按规则找案例')}
      width={1050}
      onClose={() => (comparing ? show(false) : setScope(undefined))}
    >
      <div className="rc-panel">
        {citation && !citations ? (
          <div className="rc-controls">
            {graph || error ? (
              <>
                <span role="alert">
                  {error ? tr(error) : tr('文档已更新、已下线或不在当前图谱中。请返回并重新选择。')}
                </span>
                <button
                  className="btn sm"
                  onClick={() => (visit()?.previous ? history.back() : setScope(undefined))}
                >
                  {tr('返回上一页')}
                </button>
                <button className="ad-link" onClick={() => reload((n) => n + 1)}>
                  {tr('刷新')}
                </button>
              </>
            ) : (
              <small role="status">{tr('加载中')}</small>
            )}
          </div>
        ) : comparing ? (
          <>
            <div className="rc-controls">
              <button className="btn sm" onClick={() => show(false)}>
                {tr('返回案例列表')}
              </button>
              <label>
                <input type="checkbox" checked={differences} onChange={(e) => filterDiff(e.target.checked)} />
                {tr('只看差异')}
              </label>
              <b>
                {tr('差异项')} ·{' '}
                {visible.filter((r) => new Set(r.values).size > 1).length +
                  Number(new Set(signatures).size > 1)}
              </b>
            </div>
            {error && (
              <div role="alert">
                {tr(error)}{' '}
                <button className="ad-link" onClick={() => reload((n) => n + 1)}>
                  {tr('刷新')}
                </button>
              </div>
            )}
            <div className="rc-scroll">
              <table style={{ minWidth: 100 + selected.length * 185 }}>
                <thead>
                  <tr>
                    <th>{tr('对比项')}</th>
                    {selected.map((t, n) => (
                      <th key={turnKey(t)}>
                        <button className="ad-link" onClick={() => open(t)}>
                          {t.session.name} · {tr('轮次')} {t.ordinal} <ArrowUpRight size={13} />
                        </button>
                        <div className="rc-baseline">
                          {!n ? (
                            <span className="tag green">{tr('基准')}</span>
                          ) : (
                            <button
                              className="ad-link"
                              onClick={() => pick([t, ...selected.filter((v) => v !== t)].map(turnKey))}
                            >
                              {tr('设为基准')}
                            </button>
                          )}
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {showTags && (
                    <tr>
                      <th>{tr('本体标签')}</th>
                      {selected.map((t, n) => (
                        <td key={turnKey(t)} data-diff={signatures[n] !== signatures[0]}>
                          {graph ? tags(t) : '—'}
                        </td>
                      ))}
                    </tr>
                  )}
                  {!showTags && !visible.length && (
                    <tr>
                      <td colSpan={selected.length + 1}>{tr(!graph ? '加载中' : '内容一致')}</td>
                    </tr>
                  )}
                  {visible.map(({ name, values }) => (
                    <tr key={name}>
                      <th>{tr(name)}</th>
                      {selected.map((t, n) => (
                        <td key={turnKey(t)} data-diff={values[n] !== values[0]}>
                          {values[n] || '—'}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <>
            {citation && (
              <section className="rc-citations">
                <div className="rc-controls">
                  <b>
                    {tr(citation.source === 'tenant' ? '企业知识' : '平台知识')} · {citation.ref}
                  </b>
                  <small>
                    {tr('当前线上版本')} · {citation.liveRevision.slice(0, 8)}
                  </small>
                  <div className="space" />
                  <button className="ad-link" onClick={() => change({ kind, key })}>
                    {tr('返回标签关联')}
                  </button>
                </div>
                <div className="rc-controls">
                  {(Object.keys(versions) as (keyof typeof versions)[]).map((v) => (
                    <button
                      key={v}
                      className="btn sm"
                      aria-label={tr(versions[v])}
                      aria-pressed={version === v}
                      onClick={() => {
                        setVersion(v)
                        more(30)
                      }}
                    >
                      {tr(versions[v])} <b>{matching.filter((t) => matchesVersion(t, v)).length}</b>
                    </button>
                  ))}
                </div>
                <div className="rc-controls">
                  {(Object.keys(reviews) as (keyof typeof reviews)[]).map((r) => (
                    <button
                      key={r}
                      className="btn sm"
                      aria-label={tr(reviews[r])}
                      aria-pressed={review === r}
                      onClick={() => {
                        setReview(r)
                        more(30)
                      }}
                    >
                      {tr(reviews[r])} <b>{byVersion.filter((t) => matchesReview(t, r)).length}</b>
                    </button>
                  ))}
                </div>
                <small>{tr('仅统计已完成的知识查询。同轮多次引用只计一次，跨版本可分别命中。')}</small>
              </section>
            )}
            <div className={citation ? 'rc-search' : 'rc-bar'}>
              {!citation && (
                <>
                  <select
                    aria-label={tr('索引维度')}
                    value={kind}
                    onChange={(e) => change({ kind: e.target.value as CaseKind, key: '' })}
                  >
                    {Object.entries(kinds).map(([id, label]) => (
                      <option value={id} key={id}>
                        {tr(label)}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label={tr('选择规则或标签')}
                    value={key}
                    onChange={(e) => change({ ...scope, key: e.target.value, focus: undefined })}
                  >
                    <option value="">{tr(kind === 'ontology' ? '全部轮次' : '全部有记录的轮次')}</option>
                    {options.map((id) => (
                      <option key={id} value={id}>
                        {names.get(id) ?? id} · {counts.get(id) ?? 0}
                      </option>
                    ))}
                  </select>
                </>
              )}
              <input
                type="search"
                placeholder={tr('搜索原话、回复、规则或标签')}
                aria-label={tr('搜索原话、回复、规则或标签')}
                value={q}
                onChange={(e) => {
                  query(e.target.value)
                  more(30)
                }}
              />
            </div>
            <div className="rc-controls">
              {!citation && live && (
                <button
                  className="btn sm"
                  disabled={busy}
                  onClick={() => change({ kind, key, citation: live })}
                >
                  {tr('仅看实际引用')}
                </button>
              )}
              {canPin && (
                <button
                  className="btn sm"
                  onClick={() => {
                    pin([...pinned, { kind, key, manual: manualTag }])
                    onlyManual(false)
                    change({ kind: kind === 'ontology' ? 'intent' : 'ontology', key: '' })
                  }}
                >
                  {tr('叠加筛选')}
                </button>
              )}
              {scope.agentId && (
                <button className="btn sm" onClick={() => setScope({ kind, key, citation })}>
                  {state.agents.find((a) => a.id === scope.agentId)?.name ?? scope.agentId}
                  <X size={13} />
                </button>
              )}
              {!citation && kind === 'ontology' && (
                <label>
                  <input type="checkbox" checked={manual} onChange={(e) => onlyManual(e.target.checked)} />{' '}
                  {tr('仅人工标注')}
                </label>
              )}
              <b>
                {tr('案例')} · {rows.length}
              </b>
              {kind === 'ontology' && key && index.nodes.has(key) && (
                <button
                  className="ad-link"
                  onClick={() => {
                    go('knowledge', undefined, 'ontology')
                    seedVisitState('kb.star.history', [key])
                  }}
                >
                  {tr('查看本体实体')} <ArrowUpRight size={12} />
                </button>
              )}
              <div className="space" />
              {!!selected.length && (
                <button className="btn sm" onClick={() => pick([])}>
                  {tr('清空选择')}
                </button>
              )}
              <button className="btn primary sm" disabled={selected.length < 2} onClick={() => show(true)}>
                {tr('案例对比')} {selected.length}/4
              </button>
            </div>
            {!citation && pinned.length > 0 && (
              <div className="rc-tags">
                <small>{tr('同时满足')}</small>
                {pinned.map((p, n) => (
                  <button
                    key={JSON.stringify(p)}
                    className="tag"
                    aria-label={tr('移除筛选') + ' ' + pinnedName(p)}
                    onClick={() => {
                      pin(pinned.filter((_, i) => i !== n))
                      more(30)
                    }}
                  >
                    {pinnedName(p)}
                    <X size={13} />
                  </button>
                ))}
              </div>
            )}
            {!citation && (
              <small>
                {tr('绿色为人工标注，其他标签由当前本体和历史执行记录推导。可跨筛选选择 2 至 4 个轮次。')}
              </small>
            )}
            {!graph && !error && <small role="status">{tr('加载中')}</small>}
            {graph?.truncated && <small>{tr('当前图谱仅展示部分实体。')}</small>}
            {error && (
              <div role="alert">
                {tr(error)}{' '}
                <button className="ad-link" onClick={() => reload((n) => n + 1)}>
                  {tr('刷新')}
                </button>
              </div>
            )}
            {target && eligible(target) && graph && (
              <section className="rc-edit">
                <div className="rc-controls">
                  <b>
                    {tr('标注本体标签')} · {target.session.name} · {target.ordinal}
                  </b>
                  <div className="space" />
                  <button className="icon-btn" aria-label={tr('结束标注')} onClick={() => edit('')}>
                    <X size={15} />
                  </button>
                </div>
                <div>{messageText(target.input)}</div>
                <div className="rc-tags" aria-live="polite">
                  {confirmed.map((v) => (
                    <button
                      key={v.id}
                      className="tag green"
                      data-added={added === v.nodeId}
                      disabled={busy}
                      onClick={() => void save(v.id)}
                      aria-label={tr('移除标签') + ' ' + index.nodes.get(v.nodeId)?.name}
                    >
                      {label(index.nodes.get(v.nodeId)!)}
                      <X size={13} />
                    </button>
                  ))}
                </div>
                <div className="rc-bar">
                  <input
                    type="search"
                    value={tagQuery}
                    aria-label={tr('搜索本体实体')}
                    placeholder={tr('搜索本体实体')}
                    onChange={(e) => {
                      search(e.target.value)
                      choose('')
                    }}
                  />
                  <select
                    value={tag}
                    aria-label={tr('选择本体实体')}
                    onChange={(e) => choose(e.target.value)}
                  >
                    <option value="">{tr('选择本体实体')}</option>
                    {candidates.map((n) => (
                      <option key={n.id} value={n.id}>
                        {label(n)}
                      </option>
                    ))}
                  </select>
                  <button
                    className="btn"
                    disabled={busy || !tag || !candidates.some((n) => n.id === tag)}
                    onClick={() => void save()}
                  >
                    {tr('添加标签')}
                  </button>
                </div>
              </section>
            )}
            <div className="rc-list" key={JSON.stringify([kind, key, manual, q, pinned, version, review])}>
              {rows.slice(0, limit).map((t) => {
                const id = turnKey(t)
                const checked = selected.includes(t)
                return (
                  <div key={id} className="rc-row">
                    <input
                      type="checkbox"
                      aria-label={tr('选择案例') + ' ' + t.session.name + ' ' + t.ordinal}
                      checked={checked}
                      disabled={!checked && selected.length >= 4}
                      onChange={() =>
                        pick([...selected.filter((s) => s !== t).map(turnKey), ...(checked ? [] : [id])])
                      }
                    />
                    <div>
                      <button className="rc-input" onClick={() => open(t)}>
                        {messageText(t.input)} <ArrowUpRight size={12} />
                      </button>
                      <small>
                        {t.session.name} · {tr('轮次')} {t.ordinal} · {format(t.input.createdAt)} ·{' '}
                        {tr(turnStatus(t))} {t.session.demo && tr('示例')}
                      </small>
                      {citation && (
                        <div className="rc-excerpts">
                          <p>
                            <b>{tr('当时回复')}</b>
                            {reply(t) || '—'}
                          </p>
                          <p>
                            <b>{tr('知识查询结果')}</b>
                            {passages(t) || '—'}
                          </p>
                        </div>
                      )}
                      {citation ? (
                        <div className="rc-tags">
                          <span className="tag">{revisionText(t)}</span>
                          <small>{reviewText(t)}</small>
                        </div>
                      ) : (
                        tags(t)
                      )}
                    </div>
                    {citation && t.issue && (
                      <button className="btn sm" onClick={() => go('quality', t.issue?.id, 'cases')}>
                        {tr('查看 Badcase')}
                      </button>
                    )}
                    {!citation && eligible(t) && (
                      <button
                        className="btn sm"
                        disabled={!graph || busy}
                        onClick={() => {
                          edit(id)
                          markAdded('')
                          search('')
                          choose('')
                        }}
                      >
                        <Tags size={13} />
                        {tr('标注案例')}
                      </button>
                    )}
                  </div>
                )
              })}
              {!rows.length && <p>{tr('没有符合条件的轮次')}</p>}
              {rows.length > limit && (
                <button className="btn sm" onClick={() => more(limit + 30)}>
                  {tr('加载更多')}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}
