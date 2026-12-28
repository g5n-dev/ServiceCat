import { ButtonGroup } from './ButtonGroup'
import { useEffect, useRef, useState } from 'react'
import {
  AlarmClock,
  ArrowUpRight,
  BookOpen,
  Check,
  CircleCheck,
  ListFilter,
  LoaderCircle,
  Plus,
  RotateCcw,
  ScanSearch,
  Search,
  Settings2,
  SquarePen,
} from 'lucide-react'
import {
  correctionFor,
  defaultDiscovery,
  type CorrectionKind,
  type DiscoveryConfig,
  type DiscoveryGroup,
  type DiscoveryReview,
  type DiscoveryState,
} from '../intentDiscovery'
import { api, ApiError, format, Modal, toast, type PageProps } from './ui'
import { seedVisitState, useVisitState, visit } from './navigation'
import { useT } from './i18n'
import { CorrectionCounts, correctionNames, DiscoveryLibrary, intentLabel } from './DiscoveryLibrary'
import { sequenceSeparator } from '../routing'
import './admin.css'
import './intent-discovery.css'

const root = '/quality/discovery'
const reasonLabels = { unmatched: '未匹配', lowConfidence: '低置信', corrected: '人工纠正' }
const decisions = { pending: '待确认', assigned: '已归类', ignored: '已忽略' }
type Status = keyof typeof decisions
export type DiscoveryDraft = {
  title: string
  keywords: string[]
  example: string
  source: { revision: number; id: string }
  origin?: { key: string; evidence: string; suggestion?: string }
}
export type DiscoveryChoices = Record<string, { evidence: string; ruleId: string; suggestion?: string }>
const correctionHints: Record<CorrectionKind, string> = {
  extra: '请检查多余意图的触发词，避免继续扩大匹配范围。',
  order: '请核对优先级和父子意图。',
  missing: '请核对漏掉的意图及对应表达。',
  replace: '请对照误命中和预期意图的触发词。',
  mixed: '请先逐项核对原轮和标注，再调整规则。',
}
const summary = (t: ReturnType<typeof useT>, c: DiscoveryConfig) =>
  t('近 {days} 天 · 至少 {count} 轮，来自 {sessions} 个会话')
    .replace('{days}', String(c.lookbackDays))
    .replace('{count}', String(c.minCount))
    .replace('{sessions}', String(c.minSessions))

// Older GETs and an open SSE subscription can race a settings or review response.
function latest(a?: DiscoveryState, b?: DiscoveryState) {
  if (!a || !b) return a || b
  if (a.revision !== b.revision) return a.revision > b.revision ? a : b
  return (a.last?.at ?? 0) > (b.last?.at ?? 0) ? a : b
}

export function IntentDiscovery({ state, go }: PageProps) {
  const tr = useT()
  const [snapshot, setSnapshot] = useState<DiscoveryState>()
  const live = latest(state.intentDiscovery, snapshot)
  const config = live?.config ?? defaultDiscovery
  const run = live?.last
  const [refresh, request] = useState(0)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [editing, setEditing] = useState<DiscoveryState>()
  const [library, openLibrary] = useVisitState('discovery.library.open', false)
  const [status, filter] = useVisitState<Status>('discovery.status', 'pending')
  const [agent, scope] = useVisitState('discovery.agent', '')
  const [q, search] = useVisitState('discovery.query', '')
  const [selection, select] = useVisitState('discovery.selection', '')
  const detail = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [choices, choose] = useVisitState<DiscoveryChoices>('discovery.choices', {})
  const key = visit()?.key
  useEffect(() => {
    const abort = new AbortController()
    let timer: number | undefined
    async function reload() {
      try {
        const data = await api<DiscoveryState>(
          root,
          undefined,
          'GET',
          AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
        )
        if (abort.signal.aborted) return
        setSnapshot((old) => latest(old, data))
        setLoadError('')
        if (data.config.enabled && data.nextAt)
          timer = window.setTimeout(reload, Math.max(5000, data.nextAt - Date.now() + 750))
      } catch (err) {
        if (abort.signal.aborted) return
        setLoadError(err instanceof Error ? err.message : '加载失败')
        timer = window.setTimeout(reload, 30000)
      }
    }
    void reload()
    return () => {
      abort.abort()
      clearTimeout(timer)
    }
  }, [refresh, state.intentDiscovery?.revision])

  async function submit(action: 'settings' | 'run' | 'review', body: object = {}, revision = live?.revision) {
    if (busy || revision === undefined) return
    setBusy(action)
    setError('')
    try {
      const next = await api<DiscoveryState>(
        root + '/' + action,
        { revision, ...body },
        'POST',
        AbortSignal.timeout(20000),
      )
      if (visit()?.key !== key) return
      setSnapshot((old) => latest(old, next))
      setLoadError('')
      if (action === 'settings') {
        setEditing(undefined)
        toast('扫描设置已保存')
      }
      if (action === 'run') {
        toast('扫描完成')
        filter('pending')
        search('')
        scope('')
        select('')
      }
      if (action === 'review') toast('分组处理已保存')
      // SSE also carries the new revision. A disconnected tab will refresh
      // when it reconnects or at the previously scheduled deadline.
    } catch (err) {
      if (visit()?.key !== key) return
      setError(err instanceof Error ? err.message : '操作失败')
      if (err instanceof ApiError && err.status === 409) request((n) => n + 1)
    } finally {
      setBusy('')
    }
  }

  const agents = new Map(state.agents.map((a) => [a.id, a.name]))
  const rules = new Map(state.rules.map((r) => [r.id, r]))
  const groups = run?.groups ?? []
  const reviews = new Map(
    live?.reviews.filter((d) => d.status === 'ignored' || rules.has(d.ruleId ?? '')).map((d) => [d.id, d]),
  )
  const decision = (g: DiscoveryGroup) => reviews.get(g.id)?.status ?? 'pending'
  const agentRows = groups.filter((g) => !agent || agent === g.agentId)
  const query = q.trim().toLowerCase()
  const shown = agentRows.filter(
    (g) =>
      decision(g) === status && (!query || [g.title, ...g.keywords].join(' ').toLowerCase().includes(query)),
  )
  const current = shown.find((g) => g.id === selection) ?? shown[0]
  const review = current && reviews.get(current.id)
  const evidence = current?.evidence
  const selected = current && choices[current.id]
  const suggestion = current?.ruleId ? rules.get(current.ruleId) : undefined
  const manualOnly = !!current?.corrected && !suggestion?.enabled
  const suggestionId = !manualOnly ? suggestion?.id : undefined
  const targetId =
    current &&
    evidence &&
    ((selected?.evidence === evidence && selected.suggestion === suggestionId
      ? selected.ruleId
      : undefined) ??
      (!manualOnly
        ? (suggestionId ??
          (current.keywords.length ? state.rules.find((r) => r.name === current.title)?.id : undefined))
        : undefined))
  const target = rules.get(targetId ?? '')
  const samples =
    current?.samples.flatMap((ref) => {
      const s = state.sessions.find((s) => s.id === ref.sessionId && s.agentId === current.agentId)
      const m = s?.messages.find((m) => m.id === ref.messageId && m.role === 'user')
      if (!s || !m) return []
      const actual = s.intents.filter((i) => i.messageId === m.id).map((i) => i.type)
      const label = intentLabel(state, s.agentId, s.id, m.id)
      const correction = label ? correctionFor(label.expected, actual) : undefined
      const changed =
        (label && run && label.updatedAt > run.at) || (ref.reason === 'corrected') !== !!correction
      return [{ s, m, reason: ref.reason, actual, label, correction, changed }]
    }) ?? []
  const changed = (current && samples.length !== current.samples.length) || samples.some((s) => s.changed)
  const orderExample = samples.find((s) => s.correction?.kind === 'order')
  const canDraft = !!evidence && !manualOnly && !changed && !review
  const draft = (existing?: string) => {
    if (!current || !live || !evidence || !canDraft) return
    go('intents', existing ?? 'new.discovery')
    seedVisitState('discovery.draft', {
      title: current.title,
      keywords: current.keywords,
      example:
        ((suggestion && samples.find((s) => s.correction?.target === suggestion.type)) ?? samples[0])?.m
          .text ?? '',
      source: { revision: live.revision, id: current.id },
      origin: key ? { key, evidence, suggestion: suggestionId } : undefined,
    } satisfies DiscoveryDraft)
  }
  const decide = (status: DiscoveryReview['status'] | 'pending') => {
    if (status !== 'pending' && (!evidence || changed || (status === 'assigned' && !target))) return
    if (current)
      void submit('review', { id: current.id, status, ...(status === 'assigned' && { ruleId: target?.id }) })
  }
  const noData = !run || !groups.length
  const alert = error && (
    <p role="alert" className="ad-error">
      {tr(error)}
    </p>
  )
  return (
    <div className="page ad discovery">
      <header className="page-head">
        <div>
          <h1>{tr('高频意图')}</h1>
          <p>{tr('按智能体归纳相似问法，找出反复漏识别或识别不准的需求。')}</p>
        </div>
        <div className="di-actions">
          <button type="button" className="btn" onClick={() => openLibrary(true)}>
            <BookOpen size={15} />
            {tr('案例与规则')}
          </button>
          <button
            className="btn"
            disabled={!live || !!busy}
            onClick={() => {
              setError('')
              setEditing(live)
            }}
          >
            <Settings2 size={15} />
            {tr('扫描设置')}
          </button>
          <button className="btn primary" disabled={!live || !!busy} onClick={() => submit('run')}>
            {busy === 'run' ? <LoaderCircle className="spin" size={15} /> : <ScanSearch size={15} />}
            {tr('立即扫描')}
          </button>
        </div>
      </header>
      <div className="ad-stack">
        {(loadError || (!editing && error)) && (
          <div className="di-actions" role="alert">
            <span className="ad-error">{tr(loadError || error)}</span>
            <button
              className="ad-link"
              onClick={() => {
                setError('')
                request((n) => n + 1)
              }}
            >
              {tr('刷新')}
            </button>
          </div>
        )}
        <div className="panel di-overview" aria-live="polite">
          <div className="di-schedule">
            <AlarmClock size={20} />
            <div>
              <strong>
                {!live
                  ? tr('正在加载')
                  : config.enabled
                    ? tr('每 {n} 分钟自动扫描').replace('{n}', String(config.intervalMinutes))
                    : tr('自动扫描已暂停')}
              </strong>
              <small>
                {live?.nextAt && config.enabled
                  ? tr('下次扫描') + ' ' + format(live.nextAt)
                  : tr('可随时手动扫描')}
              </small>
            </div>
          </div>
          <div>
            <small>{tr('扫描轮次')}</small>
            <strong>{run?.scanned ?? '—'}</strong>
          </div>
          <div>
            <small>{tr('候选轮次')}</small>
            <strong>{run?.candidates ?? '—'}</strong>
          </div>
          <div>
            <small>{tr('高频分组')}</small>
            <strong>{run?.qualified ?? '—'}</strong>
          </div>
          <div>
            <small>{tr('待确认')}</small>
            <strong className="di-accent">
              {run ? groups.filter((g) => !reviews.has(g.id)).length : '—'}
            </strong>
          </div>
        </div>
        <div className="ad-between di-caption">
          <div>
            {run ? (
              <>
                {tr(run.source === 'scheduled' ? '定时扫描' : '手动扫描')} · {format(run.at)}
              </>
            ) : (
              tr('尚未扫描')
            )}
          </div>
          <div>{summary(tr, run?.config ?? config)}</div>
        </div>
        {run &&
          (
            ['lookbackDays', 'minCount', 'minSessions', 'includeLowConfidence', 'lowConfidence'] as const
          ).some((k) => run.config[k] !== config[k]) && (
            <div className="di-note">{tr('设置已更改。当前仍为上次结果，可立即扫描以更新。')}</div>
          )}
        {run?.truncated && (
          <div className="di-note">
            {tr('每次最多展示 40 组，优先展示待确认的高频分组。处理后可重新扫描。')}
          </div>
        )}
        {noData ? (
          <section className="panel di-empty">
            <ScanSearch size={32} className="empty-icon" aria-hidden="true" />
            <h2>
              {tr(!run ? '等待首次扫描' : run.candidates ? '暂无达到门槛的高频问法' : '暂无需要归类的问法')}
            </h2>
            <p>
              {tr(
                !run
                  ? '扫描本租户的真实会话，按相似表达和关键词归类。示例、仿真和生成中的轮次不参与。'
                  : run.candidates
                    ? '可降低最少出现轮次或最少会话数，重新扫描。'
                    : '可扩大回看范围，或在意图概览中逐条查看识别情况。',
              )}
            </p>
            <button className="ad-link" onClick={() => go('insights')}>
              {tr('查看意图概览')} <ArrowUpRight size={14} />
            </button>
          </section>
        ) : (
          <div className="panel di-work">
            <div ref={list} className="di-index">
              <div className="di-filters">
                <label>
                  <Search size={14} />
                  <input
                    type="search"
                    aria-label={tr('搜索分组或关键词')}
                    placeholder={tr('搜索分组或关键词')}
                    value={q}
                    onChange={(e) => search(e.target.value)}
                  />
                </label>
                <select value={agent} aria-label={tr('智能体筛选')} onChange={(e) => scope(e.target.value)}>
                  <option value="">{tr('全部智能体')}</option>
                  {[...new Set([...groups.map((g) => g.agentId), ...(agent ? [agent] : [])])].map((id) => (
                    <option value={id} key={id}>
                      {agents.get(id) || id}
                    </option>
                  ))}
                </select>
              </div>
              <ButtonGroup variant="underline" className="di-tabs">
                {(Object.keys(decisions) as Status[]).map((k) => (
                  <button key={k} aria-pressed={k === status} onClick={() => filter(k)}>
                    {tr(decisions[k])} <b>{agentRows.filter((g) => decision(g) === k).length}</b>
                  </button>
                ))}
              </ButtonGroup>
              <div className="di-scroll">
                {shown.map((g) => (
                  <button
                    className="di-item"
                    key={g.id}
                    aria-pressed={current === g}
                    onClick={() => {
                      select(g.id)
                      if (window.matchMedia('(max-width: 800px)').matches)
                        detail.current?.scrollIntoView({ block: 'start' })
                    }}
                  >
                    <span>
                      <b>{g.title}</b>
                      <strong>
                        {g.count} {tr('轮')}
                      </strong>
                    </span>
                    <small>
                      {agents.get(g.agentId) ?? g.agentId} · {g.sessions} {tr('个会话')}
                    </small>
                    <i style={{ width: (100 * g.count) / Math.max(1, shown[0].count) + '%' }} />
                  </button>
                ))}
                {!shown.length && <p className="di-none">{tr('没有符合条件的分组')}</p>}
              </div>
            </div>
            <div className="di-detail" ref={detail}>
              {!current ? (
                <div className="di-empty">
                  <ListFilter size={25} />
                  <h2>{tr('当前筛选下没有分组')}</h2>
                  <button
                    className="ad-link"
                    onClick={() => {
                      search('')
                      scope('')
                      filter(decision(groups[0]))
                    }}
                  >
                    {tr('查看最高频分组')}
                  </button>
                </div>
              ) : (
                <>
                  <div className="ad-between">
                    <h2>
                      {current.title}
                      <span className="tag">{tr(decisions[decision(current)])}</span>
                    </h2>
                    <button
                      className="ad-link"
                      disabled={!!busy || (!review && (!evidence || changed))}
                      onClick={() => decide(review ? 'pending' : 'ignored')}
                    >
                      {review ? (
                        <>
                          <RotateCcw size={14} />
                          {tr('恢复待确认')}
                        </>
                      ) : (
                        tr('忽略此组')
                      )}
                    </button>
                  </div>
                  <p className="di-meta">
                    {agents.get(current.agentId) ?? current.agentId} · {tr('最近出现')}{' '}
                    {format(current.lastAt)}
                  </p>
                  <div className="di-mix">
                    {(Object.keys(reasonLabels) as DiscoveryGroupReason[]).map((k) => (
                      <span key={k}>
                        {tr(reasonLabels[k])} <b>{current[k]}</b>
                      </span>
                    ))}
                  </div>
                  {!!current.corrected && (
                    <div className="di-corrections">
                      <CorrectionCounts counts={current.corrections} />
                      {orderExample && evidence && !changed && (
                        <button
                          className="ad-link"
                          onClick={() => {
                            go('intents')
                            seedVisitState('discovery.priority', {
                              agentId: current.agentId,
                              text: orderExample.m.text,
                            })
                          }}
                        >
                          {tr('核对优先级')} <ArrowUpRight size={13} />
                        </button>
                      )}
                    </div>
                  )}
                  {(!evidence || changed) && (
                    <p className="di-note di-review" role="status">
                      {tr(
                        !evidence
                          ? '旧版报告缺少分组依据，请重新扫描后再处理。'
                          : '案例或标注已有变化，请重新扫描后核对。',
                      )}
                    </p>
                  )}
                  {!!evidence && !manualOnly && !changed && (
                    <div className="di-keywords">
                      {current.keywords.map((k) => (
                        <span className="tag" key={k}>
                          {k}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="di-resolution">
                    {review ? (
                      <div className="di-actions">
                        <CircleCheck size={16} />
                        <b>{review.status === 'assigned' ? rules.get(review.ruleId!)?.name : tr('已忽略')}</b>
                        <small>
                          {review.by} · {format(review.at)}
                        </small>
                        {review.ruleId && (
                          <button className="ad-link" onClick={() => go('intents', review.ruleId)}>
                            {tr('查看规则')} <ArrowUpRight size={13} />
                          </button>
                        )}
                      </div>
                    ) : !evidence || changed ? (
                      <button className="btn sm" disabled={!!busy} onClick={() => void submit('run')}>
                        {tr('重新扫描')}
                      </button>
                    ) : (
                      <>
                        <div className="ad-between">
                          <b>{tr('归入已有意图')}</b>
                          {suggestion && !manualOnly && (
                            <small>
                              {tr('建议意图')} · {suggestion.name}
                            </small>
                          )}
                        </div>
                        {manualOnly && (
                          <p className="di-explain">
                            {tr('无法确定应补充表达的意图。请先核对原轮，手动归类只记录关联，不改规则。')}
                          </p>
                        )}
                        <div className="di-assignment">
                          <select
                            aria-label={tr('选择归类意图')}
                            value={target?.id ?? ''}
                            onChange={(e) =>
                              choose({
                                ...choices,
                                [current.id]: { evidence, ruleId: e.target.value, suggestion: suggestionId },
                              })
                            }
                          >
                            <option value="">{tr('选择归类意图')}</option>
                            {state.rules.map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.name} · {r.type}
                                {!r.enabled ? ' · ' + tr('已停用') : ''}
                              </option>
                            ))}
                          </select>
                          <button
                            className="btn primary"
                            disabled={!target || !!busy}
                            onClick={() => decide('assigned')}
                          >
                            <Check size={15} />
                            {tr('确认归类')}
                          </button>
                        </div>
                        {canDraft && (
                          <div className="di-actions">
                            <button
                              className="btn sm"
                              disabled={!!busy || !target}
                              onClick={() => draft(target?.id)}
                            >
                              <SquarePen size={14} />
                              {tr('补充表达')}
                            </button>
                            <button className="btn sm" disabled={!!busy} onClick={() => draft()}>
                              <Plus size={14} />
                              {tr('新建意图')}
                            </button>
                            <small>{tr('归类只记录结论，线上规则需单独保存。')}</small>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                  <div className="ad-between">
                    <h3>{tr('代表问法')}</h3>
                    <small>{tr('最多展示 5 条原话')}</small>
                  </div>
                  <div className="di-samples">
                    {samples.map(({ s, m, reason, actual, label, correction }) => (
                      <div key={s.id + '/' + m.id} className="di-sample">
                        <button className="di-turn" onClick={() => go('quality', m.id, 'metrics')}>
                          <span>
                            <b>{m.text}</b>
                            <small>
                              {tr(reasonLabels[reason])} · {s.name} · {format(m.createdAt)}
                            </small>
                          </span>
                          <span className="ad-link">
                            {tr('查看轮次')}
                            <ArrowUpRight size={13} />
                          </span>
                        </button>
                        {(reason === 'corrected' || correction) && (
                          <div className="di-correction">
                            <div>
                              <span>{tr('原轮识别')}</span>
                              <bdi>{actual.join(sequenceSeparator) || tr('不可用')}</bdi>
                            </div>
                            {label ? (
                              <>
                                <div>
                                  <span>
                                    {tr(
                                      label.expected.includes(sequenceSeparator)
                                        ? '当前标注'
                                        : '当前标注（首意图）',
                                    )}
                                  </span>
                                  <bdi>{label.expected}</bdi>
                                </div>
                                <div className="di-remedy">
                                  {correction ? (
                                    <>
                                      <strong>
                                        {tr(correctionNames[correction.kind])}
                                        {correction.target && ' · ' + correction.target}
                                      </strong>
                                      <span>{tr(correctionHints[correction.kind])}</span>
                                    </>
                                  ) : (
                                    <span>{tr('符合当前标注')}</span>
                                  )}
                                  <button
                                    className="ad-link"
                                    onClick={() => go('quality', label.id, 'cases')}
                                  >
                                    {tr('核对标注')} <ArrowUpRight size={13} />
                                  </button>
                                </div>
                              </>
                            ) : (
                              <small>{tr('当前标注不可用')}</small>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                    {!samples.length && <p className="di-none">{tr('来源会话已不可用，请重新扫描。')}</p>}
                  </div>
                  <button
                    className="ad-link di-back"
                    onClick={() => list.current?.scrollIntoView({ block: 'start' })}
                  >
                    {tr('返回分组')}
                  </button>
                </>
              )}
            </div>
          </div>
        )}
        <p className="ad-hint">
          {tr('只在本租户内分析未匹配、人工纠正及可选的低置信轮次。每轮只计一次，自动扫描不修改线上意图。')}
        </p>
      </div>
      {library && (
        <DiscoveryLibrary
          state={state}
          go={go}
          assets={live?.assets ?? []}
          onClose={() => openLibrary(false)}
        />
      )}
      {editing && (
        <Settings
          initial={editing}
          stale={editing.revision !== live?.revision}
          busy={!!busy}
          error={alert}
          close={() => {
            if (!busy) {
              setEditing(undefined)
              setError('')
            }
          }}
          reset={() => {
            setEditing(live)
            setError('')
          }}
          save={(config) => submit('settings', { config }, editing.revision)}
          key={editing.revision}
        />
      )}
    </div>
  )
}
type DiscoveryGroupReason = keyof typeof reasonLabels

function Settings({
  initial,
  stale,
  busy,
  error,
  close,
  reset,
  save,
}: {
  initial: DiscoveryState
  stale: boolean
  busy: boolean
  error: React.ReactNode
  close: () => void
  reset: () => void
  save: (config: DiscoveryConfig) => void
}) {
  const tr = useT()
  const [config, set] = useState(initial.config)
  const number = (
    key: 'intervalMinutes' | 'lookbackDays' | 'minCount' | 'minSessions' | 'lowConfidence',
    title: string,
    min: number,
    max: number,
  ) => (
    <label className="field">
      {tr(title)}
      <input
        type="number"
        required
        min={min}
        max={max}
        step={1}
        aria-label={tr(title)}
        value={Number.isNaN(config[key]) ? '' : config[key]}
        onChange={(e) => set({ ...config, [key]: e.target.valueAsNumber })}
      />
    </label>
  )
  return (
    <Modal title={tr('扫描设置')} onClose={close} width={520}>
      <form
        className="form di-settings"
        inert={busy}
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy && !stale) save(config)
        }}
      >
        <label>
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(e) => set({ ...config, enabled: e.target.checked })}
          />
          {tr('开启定时扫描')}
        </label>
        <div className="di-fields">
          {number('intervalMinutes', '扫描间隔（分钟）', 1, 10080)}
          {number('lookbackDays', '回看天数', 1, 30)}
          {number('minCount', '最少出现轮次', 2, 100)}
          {number('minSessions', '最少会话数', 1, 100)}
        </div>
        <label>
          <input
            type="checkbox"
            checked={config.includeLowConfidence}
            onChange={(e) =>
              set({
                ...config,
                includeLowConfidence: e.target.checked,
                lowConfidence: e.target.checked ? config.lowConfidence : initial.config.lowConfidence,
              })
            }
          />
          {tr('纳入低置信轮次')}
        </label>
        {config.includeLowConfidence && number('lowConfidence', '置信度低于（%）', 1, 100)}
        <p className="ad-hint">
          {tr('按智能体分别统计。未匹配和人工纠正的轮次始终纳入。暂停定时扫描后仍可手动运行。')}
        </p>
        {stale ? (
          <div className="di-actions">
            <span className="ad-error" role="alert">
              {tr('高频意图已更新，请刷新后重试')}
            </span>
            <button type="button" className="ad-link" onClick={reset}>
              {tr('重新载入设置')}
            </button>
          </div>
        ) : (
          error
        )}
        <div className="foot">
          <button className="btn" disabled={busy} type="button" onClick={close}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={busy || stale} type="submit">
            {tr('保存设置')}
          </button>
        </div>
      </form>
    </Modal>
  )
}
