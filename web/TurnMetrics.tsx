import { ButtonGroup } from './ButtonGroup'
import { branchIndex } from './branchIndex'
import { DispatchDialog } from './DispatchDialog'
import { RuleCases } from './RuleCases'
import { caseKey, turnKey, type CaseScope } from '../ruleCases'
import type { DashboardTurnScope } from '../dashboard'
import { useMemo, useState } from 'react'
import {
  Send,
  Tags,
  AudioLines,
  Waypoints,
  Workflow,
  Layers,
  ListChecks,
  PenLine,
  X,
  CircleCheck,
  ChevronRight,
  Flag,
  GitBranch,
  MessageSquareText,
  Search,
  SlidersHorizontal,
} from 'lucide-react'
import { buildTurns, problemTurn, turnStatus, type Turn } from '../turns'
import { useT } from './i18n'
import { allTime, dateMatch, DateFields, PeriodFilter } from './DateFields'
import { TurnDetail } from './TurnDetail'
import { duration, intentName, ordered, phases, stage, messageText, unreviewed } from './turnView'
import { channels, format, Modal, navigateHash, type PageProps } from './ui'
import { seedVisitState, useVisitState, visit } from './navigation'
import { turnSignals, signalPanels, diagnosticFilters, settled, downlink, type Panel } from '../turnSignals'
import { controlLabels, orchestration } from '../turnOrchestration'
import { followUpPanel, followUpSignals } from './turnFollowUp'
import { sourceOf } from './trainingDraft'
import './turns.css'

const nested = (turn: Turn) => turn.intents.some((i) => i.parentIntentId)

// Resolve links before filtering. A continuation can be a status read with
// no intent of its own. Never count the original job against it a second time.
function turnLinks(turns: Turn[]) {
  const inputs = new Map(turns.map((t) => [turnKey(t), t]))
  const intents = new Map<string, Turn>()
  const sources = new Map<Turn, Turn>()
  const linked = new Set<Turn>()
  for (const t of turns) for (const i of t.intents) intents.set(caseKey(t.session.id, i.id), t)
  for (const turn of turns) {
    const from = turn.input.caseInfo?.continuedFrom
    if (from) {
      linked.add(turn)
      const source = inputs.get(caseKey(turn.session.id, from))
      if (source && source.ordinal < turn.ordinal) {
        linked.add(source)
        sources.set(turn, source)
      }
    }
    for (const intent of turn.intents) {
      for (const id of [intent.resumesId, intent.interruptedId]) {
        if (!id) continue
        linked.add(turn)
        const prior = intents.get(caseKey(turn.session.id, id))
        if (prior) linked.add(prior)
      }
    }
  }
  return { linked, sources }
}
export function TurnMetrics({ state, go, id, user }: PageProps) {
  const tr = useT()
  const [caseScope, setCaseScope] = useVisitState<CaseScope | undefined>('case.scope', undefined)
  const [selection, select] = useState<Turn[]>()
  const turns = useMemo(() => buildTurns(state), [state.sessions, state.events, state.tasks, state.badCases])
  const forks = useMemo(() => branchIndex(state.sessions), [state.sessions])
  const forkCount = (t: Turn) => forks.get(t.session.id)?.get(t.input.id)?.length ?? 0
  const { linked, sources } = useMemo(() => turnLinks(turns), [turns])
  const [snapshot, setSnapshot] = useVisitState<DashboardTurnScope | undefined>('turn.dashboard', undefined)
  const sample = useMemo(() => snapshot && new Set(snapshot.ids), [snapshot])
  const [filter, set] = useVisitState('turn.filters', {
    q: '',
    agent: '',
    channel: '',
    view: 'all',
    panel: (snapshot?.panel ?? 'overview') as Panel | 'followup',
    metric: String(snapshot?.metric ?? ''),
    demo: true,
    sandbox: true,
    period: allTime,
  })
  const [count, more] = useVisitState('turn.count', 50)
  const chosen = id
    ? (turns.find((t) => t.input.id === id) ?? turns.find((t) => t.traceId === id))
    : undefined
  const update = (patch: Partial<typeof filter>) => {
    set({ ...filter, ...patch })
    more(50)
  }
  const key = filter.q.trim().toLowerCase()
  const inPeriod = dateMatch(filter.period)
  const periodProps = { value: filter.period, change: (period: typeof allTime) => update({ period }) }
  const filtered = turns.filter(
    (t) =>
      !t.input.inherited &&
      (!sample || sample.has(t.input.id)) &&
      (!filter.agent || t.session.agentId === filter.agent) &&
      (!filter.channel || t.session.channel === filter.channel) &&
      (filter.demo || !t.session.demo) &&
      (filter.sandbox || !t.session.simulation?.sandbox) &&
      inPeriod(t.input.createdAt) &&
      (!key ||
        [
          t.input.id,
          t.session.name,
          t.session.id,
          t.traceId,
          t.input.text,
          ...t.intents.flatMap((i) => [i.type, i.id, i.ruleId, intentName(state, i)]),
        ].some((s) => s?.toLowerCase().includes(key))),
  )
  const panels = { ...signalPanels, followup: followUpPanel }
  const { groups: signals, eligible } =
    filter.panel === 'followup'
      ? followUpSignals(filtered)
      : { groups: turnSignals(filtered, filter.panel), eligible: filtered }
  const diagnostics = filter.panel === 'overview' ? diagnosticFilters(filtered) : []
  const selected = [...signals, ...diagnostics].find((s) => s.label === filter.metric)
  const scope = selected?.rows ?? eligible
  const timing = selected && 'measure' in selected ? selected.measure : undefined
  const control = filter.panel === 'orchestration'
  const column = timing
    ? selected!.label.split(' P')[0]
    : filter.panel === 'voice'
      ? 'Tvoice'
      : filter.panel === 'execution'
        ? '规划耗时'
        : '回复耗时'
  const toggleMetric = (label: string) =>
    update({ metric: filter.metric === label ? '' : label, view: 'all' })
  const groups = [
    ['all', '全部轮次', scope],
    ['unreviewed', '未复核', scope.filter(unreviewed)],
    ['passed', '已通过', scope.filter((t) => !!t.review && !t.issue)],
    ['multi', '多意图', scope.filter((t) => t.intents.length > 1)],
    ['nested', '嵌套意图', scope.filter(nested)],
    ['branches', '有分支', scope.filter(forkCount)],
    ['linked', '跨轮衔接', scope.filter((t) => linked.has(t))],
    ['problems', '需关注', scope.filter(problemTurn)],
    ['approval', '待审批', scope.filter((t) => turnStatus(t) === '待审批')],
    ['flag', '已收录', scope.filter((t) => t.issue)],
  ] as const
  const rows = groups.find(([k]) => k === filter.view)?.[2] || scope
  const batch = rows.filter((t) => settled(t) && t.input.text.trim())
  function annotate() {
    if (!batch.length) return
    go('quality', undefined, 'training')
    seedVisitState('training.queue', batch.map(sourceOf))
    seedVisitState('training.source', sourceOf(batch[0]))
  }
  // A detail opens a separate history entry. Carry the operator's filter
  // across without leaking the search text into URLs or browser history.
  const [fromList] = useVisitState('turn.fromList', false)
  function inspect(t: Turn) {
    go('quality', t.input.id, 'metrics')
    if (snapshot) seedVisitState('turn.dashboard', snapshot)
    seedVisitState('turn.filters', filter)
    seedVisitState('turn.count', count)
    seedVisitState('turn.fromList', true)
    if (filter.panel === 'followup') seedVisitState('turn.tuning', true)
  }
  const close = () => {
    if (visit()?.previous) history.back()
    else navigateHash('quality?tab=metrics', true)
  }
  return (
    <div className="page tm-page">
      <header className="page-head">
        <div>
          <h1>{tr('轮次观测')}</h1>
          <p>{tr('每次用户发言单独成轮，延迟返回的任务按原轮次归集。')}</p>
        </div>
        {selection && (
          <DispatchDialog
            canAddStaff={user?.role === 'admin'}
            turns={selection}
            onCreated={(id) => go('quality', id, 'challenges')}
            onClose={() => select(undefined)}
          />
        )}
        <div className="tm-controls">
          <button className="btn" onClick={() => go('trace', undefined, 'system')}>
            {tr('系统 APM')}
          </button>
          <button className="btn" onClick={() => setCaseScope({ kind: 'ontology', key: '' })}>
            <Tags size={15} />
            {tr('按规则找案例')}
          </button>
          <button className="btn" disabled={!rows.length} onClick={() => select(rows)}>
            <Send size={15} />
            {tr('分发评测')}
          </button>
          <button className="btn" onClick={() => go('quality', undefined, 'cases')}>
            <Flag size={15} />
            {tr('Badcase 管理')}
          </button>
          <button className="btn" onClick={() => go('quality', undefined, 'policy')}>
            <SlidersHorizontal size={15} />
            {tr('策略对比评测')}
          </button>
          <button className="btn primary" onClick={annotate} disabled={!batch.length}>
            <PenLine size={15} />
            {tr('连续标注')} · {batch.length}
          </button>
        </div>
      </header>
      <div className="tm-filter">
        <label className="tm-search">
          <Search size={15} />
          <input
            type="search"
            aria-label={tr('搜索轮次')}
            placeholder={tr('客户、原话、意图或编号')}
            value={filter.q}
            onChange={(e) => update({ q: e.target.value })}
          />
        </label>
        <select
          aria-label={tr('选择智能体')}
          value={filter.agent}
          onChange={(e) => update({ agent: e.target.value })}
        >
          <option value="">{tr('全部智能体')}</option>
          {state.agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        <select
          aria-label={tr('筛选渠道')}
          value={filter.channel}
          onChange={(e) => update({ channel: e.target.value })}
        >
          <option value="">{tr('所有渠道')}</option>
          {Object.entries(channels).map(([k, v]) => (
            <option key={k} value={k}>
              {tr(v)}
            </option>
          ))}
        </select>
        <PeriodFilter label={tr('统计时段')} {...periodProps} />
        <label>
          <input type="checkbox" checked={filter.demo} onChange={(e) => update({ demo: e.target.checked })} />{' '}
          {tr('包含示例')}
        </label>
        <label>
          <input
            type="checkbox"
            checked={filter.sandbox}
            onChange={(e) => update({ sandbox: e.target.checked })}
          />{' '}
          {tr('包含沙盒')}
        </label>
      </div>
      <DateFields {...periodProps} />
      <section className="panel tm-board">
        <div className="tm-board-top">
          <ButtonGroup variant="segment" className="tm-panels">
            {(['overview', 'voice', 'execution', 'orchestration', 'followup'] as const).map((key, i) => {
              const Icon = [ListChecks, AudioLines, Layers, Waypoints, Workflow][i]
              return (
                <button
                  key={key}
                  aria-pressed={filter.panel === key}
                  onClick={() => update({ panel: key, metric: '', view: 'all' })}
                >
                  <Icon size={15} />
                  {tr(panels[key][0])}
                </button>
              )
            })}
          </ButtonGroup>
          <small>{tr('点击指标筛选轮次，耗时按降序排列')}</small>
        </div>
        <div className="tm-summary" data-control={control || undefined}>
          {signals.map(({ label, value, range, rows }) => (
            <button
              key={label}
              disabled={!rows.length && label !== filter.metric}
              aria-pressed={label === filter.metric}
              onClick={() => toggleMetric(label)}
            >
              <small>{tr(label)}</small>
              <strong>{value}</strong>
              <small>{range || tr('轮次')}</small>
            </button>
          ))}
        </div>
        <div className="tm-scope">
          <span>
            {tr(panels[filter.panel][1])}
            {filter.panel === 'overview' && ' ' + signals[1].range}
          </span>
          {diagnostics.map(({ label, rows }) => (
            <button
              key={label}
              aria-pressed={label === filter.metric}
              onClick={() => toggleMetric(label)}
              disabled={!rows.length && label !== filter.metric}
            >
              {tr(label)} <b>{rows.length}</b>
            </button>
          ))}
        </div>
      </section>
      {sample && (
        <button
          className="tm-chip"
          onClick={() => {
            setSnapshot(undefined)
            more(50)
          }}
        >
          {tr('大盘样本')} · {sample.size} <X size={14} />
        </button>
      )}
      {selected && (
        <button className="tm-chip" onClick={() => toggleMetric(selected.label)}>
          {tr(selected.label)} · {selected.rows.length} <X size={14} />
        </button>
      )}
      <section className="panel tm-table">
        <ButtonGroup variant="underline" className="tm-tabs">
          {groups.map(([k, label, items]) => (
            <button key={k} aria-pressed={filter.view === k} onClick={() => update({ view: k })}>
              {tr(label)} <small>{items.length}</small>
            </button>
          ))}
        </ButtonGroup>
        <div className="tm-grid tm-head">
          {['客户与轮序', '用户原话', '意图判定', control ? '话轮编排' : '处理状态', '阶段记录', column].map(
            (c) => (
              <span key={c}>{tr(c)}</span>
            ),
          )}
        </div>
        {rows.slice(0, count).map((t) => {
          const branches = forkCount(t)
          const present = new Set(t.events.map((e) => stage(e.type)))
          const names = ordered(t).map((i) => intentName(state, i))
          const source = sources.get(t)
          const continuation = source
            ? tr('续接') + ' · ' + tr('轮次') + ' ' + source.ordinal
            : t.input.caseInfo?.continuedFrom
              ? tr('关联轮次未保留')
              : undefined
          return (
            <button
              className="tm-grid tm-item"
              data-fork={branches || undefined}
              key={t.input.id}
              onClick={() => inspect(t)}
            >
              <span className="tm-col">
                <b className="ellipsis">{t.session.name}</b>
                <small>
                  {tr('轮次')} {t.ordinal} · {tr(channels[t.session.channel])} {t.session.demo && tr('示例')}
                  {t.session.simulation?.sandbox && tr('沙盒')}
                </small>
              </span>
              <span className="tm-col">
                <span className="ellipsis">{messageText(t.input)}</span>
                <small>
                  {format(t.input.createdAt)}{' '}
                  {branches || t.session.fork ? (
                    <span className="tm-branch-count">
                      <GitBranch size={12} aria-hidden />
                      {branches ? tr('分支') + ' · ' + branches : tr('分支会话')}
                    </span>
                  ) : null}
                  {t.issue ? (
                    <span className="tm-reviewed issue">
                      <Flag size={12} />
                      {tr('已收录')}
                    </span>
                  ) : (
                    t.review && (
                      <span className="tm-reviewed">
                        <CircleCheck size={12} />
                        {tr('复核通过')}
                      </span>
                    )
                  )}
                </small>
              </span>
              <span className="tm-decision" title={names.join(' → ') || continuation}>
                <span className="ellipsis">{names[0] || continuation || '—'}</span>
                {names.length > 1 && <small>+{names.length - 1}</small>}
                {nested(t) && <GitBranch size={13} aria-label={tr('嵌套意图')} />}
              </span>
              <span className={'tm-tone ' + (problemTurn(t) ? 'warn' : '')}>
                {tr(control ? controlLabels[orchestration(t).kind] : turnStatus(t))}
              </span>
              <span
                className="tm-phases"
                title={phases
                  .filter((_, i) => present.has(i))
                  .map(tr)
                  .join(' · ')}
              >
                {phases.map((v, i) => (
                  <i key={v} data-stage={present.has(i) ? i : undefined} />
                ))}
              </span>
              <code>
                {duration(
                  timing
                    ? timing(t)
                    : filter.panel === 'voice'
                      ? downlink(t)
                      : filter.panel === 'execution'
                        ? t.input.caseInfo?.dispatch?.planMs
                        : t.latency,
                )}
              </code>
              <ChevronRight size={15} />
            </button>
          )
        })}
        {!rows.length && (
          <div className="tm-empty">
            <MessageSquareText />
            <p>{tr('没有符合条件的轮次')}</p>
            <button
              className="btn sm"
              onClick={() =>
                update({
                  agent: '',
                  q: '',
                  channel: '',
                  view: 'all',
                  metric: '',
                  period: allTime,
                  demo: true,
                  sandbox: true,
                })
              }
            >
              {tr('清除筛选')}
            </button>
            <button className="btn sm" onClick={() => go('sessions')}>
              {tr('实时会话')}
            </button>
          </div>
        )}
        {count < rows.length && (
          <button className="btn sm tm-more" onClick={() => more(count + 50)}>
            {tr('加载更多')}
          </button>
        )}
      </section>
      <footer className="tm-legend">
        {tr('阶段记录')}
        {phases.map((p, i) => (
          <span key={p}>
            <i data-stage={i} />
            {tr(p)}
          </span>
        ))}
        <span>
          <i />
          {tr('无记录')}
        </span>
      </footer>
      {!id && caseScope && (
        <RuleCases state={state} turns={rows} go={go} scope={caseScope} setScope={setCaseScope} />
      )}
      {id &&
        (chosen ? (
          <TurnDetail
            turn={chosen}
            related={turns
              .filter((t) => t.session.id === chosen.session.id)
              .sort((a, b) => a.ordinal - b.ordinal)}
            queue={fromList ? rows : undefined}
            go={go}
            state={state}
            close={close}
          />
        ) : (
          <Modal title={tr('未找到轮次')} onClose={close}>
            <button className="btn" onClick={close}>
              {tr('返回')}
            </button>
          </Modal>
        ))}
    </div>
  )
}
