import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight,
  BrainCircuit,
  CircleAlert,
  Copy,
  FlaskConical,
  Layers3,
  LoaderCircle,
  Play,
  Plus,
  Redo2,
  RotateCcw,
  Save,
  Square,
  Trash2,
  Undo2,
  Waypoints,
} from 'lucide-react'
import {
  defaultPlanner,
  plannerChannels,
  usesPlanner,
  type PlannerNode,
  type PlanningAgent,
} from '../planning'
import { useT } from './i18n'
import { api, toast, type PageProps } from './ui'
import { useMutation } from './StudioControls'
import { navigateHash, openPlannerTrace, seedVisitState, useVisitState } from './navigation'
import { PlannerGraph } from './PlannerGraph'
import { PlannerFields } from './PlannerFields'
import { PlannerTrace, RunBrowser } from './PlannerTrace'
import { plannerHistory, findRun, type PlannerRun } from './plannerHistory'
import './studio.css'
import './planner.css'

const examples = [
  ['并行查询', '查一下订单 SC20260519 状态和物流，再查耳机保修多久'],
  ['核验未发货订单', '查 SC20260518 的物流'],
  ['订单号未命中', '查 SC999999 的物流'],
  ['验证写入隔离', '帮我取消订单 SC20260518'],
]
type Props = PageProps & { current?: PlanningAgent; locked: boolean }
const tabs = [
  ['config', '配置编排', Layers3],
  ['trial', '独立试跑', FlaskConical],
  ['runs', '执行链路', Waypoints],
] as const
type Edit = { base: PlanningAgent; history: PlanningAgent[]; index: number }
function copyProfile(p: PlanningAgent, name: string) {
  navigateHash('planners/new?tab=config', false, true)
  seedVisitState('planner.copy', { ...p, id: '', name: name.slice(0, 60), channel: 'manual', version: 0 })
}

function configProblem(state: PageProps['state'], p: PlanningAgent) {
  const host = state.agents.find((a) => a.id === p.agentId)
  if (!p.name.trim()) return '请填写规划名称'
  if (!host?.enabled) return '请选择已启用的服务智能体'
  if (host.flowId || host.topic?.enabled) return '请选用未绑定流程、未启用主题约束的智能体'
  if (!p.tools.length) return '请至少启用一项只读工具'
  if (
    p.tools.some(
      (key) =>
        !host.capabilityIds.includes(key) ||
        !state.capabilities.some(
          (c) => c.id === key && c.enabled && c.kind === 'builtin' && c.risk === 'low',
        ) ||
        !state.rules.some(
          (r) => r.enabled && !r.parentId && r.type === key && r.capabilityId === key && r.risk === 'low',
        ),
    )
  )
    return '请检查工具授权和已启用的只读意图'
  if (
    (!state.policy.agentId || state.policy.agentId === host.id) &&
    (state.policy.approval === 'all' || state.policy.minConfidence > 0.65)
  )
    return '当前审批或置信度策略不允许规划查询'
  if (
    [p.modelId, p.reviewerId].some((id) => id && !state.models.some((m) => m.id === id && m.kind === 'chat'))
  )
    return '请检查规划或评估模型'
  if (p.channel !== 'manual' && host.assistance?.readLimit === 0)
    return '服务智能体的辅助查询已关闭，请先核对读取上限'
  if (
    state.planners?.some(
      (other) =>
        other.id !== p.id &&
        other.agentId === p.agentId &&
        [true, false].some((voice) => usesPlanner(p.channel, voice) && usesPlanner(other.channel, voice)),
    )
  )
    return '该智能体在此渠道已有规划 Agent，请先调整接入范围'
}
function Editor({
  current,
  locked,
  state,
  go,
  edit,
  update,
  mutation,
}: Props & { edit?: Edit; update: (value?: Edit) => void; mutation: ReturnType<typeof useMutation> }) {
  const tr = useT()
  const { isCurrent, busy, run, alert, setError } = mutation
  const [source] = useVisitState<PlanningAgent | undefined>('planner.copy', undefined)
  const [target] = useVisitState(
    'planner.host',
    new URLSearchParams(location.hash.split('?')[1]).get('agent') ||
      state.agents.find((a) => a.enabled && !a.flowId && !a.topic?.enabled)?.id ||
      state.agents[0]?.id ||
      '',
  )
  const [saved, ack] = useVisitState<PlanningAgent | undefined>('planner.saved', undefined)
  const [tryVersion, tryAfterSave] = useState<number>()
  const [selected, pick] = useVisitState<PlannerNode>('planner.node', 'goal')
  // The HTTP acknowledgement and the workspace patch can arrive in either
  // order. Keep the new editor mounted until its durable ID is resolvable.
  useEffect(() => {
    if (
      !saved ||
      !isCurrent() ||
      !state.planners?.some((p) => p.id === saved.id && p.version >= saved.version)
    )
      return
    if (tryVersion === saved.version) go('planners', saved.id, 'trial')
    else if (!current) navigateHash('planners/' + saved.id + '?tab=config', true)
  }, [saved, current, state.planners, tryVersion])
  const inspector = useRef<HTMLDivElement>(null)
  const initial =
    saved && (!current || (saved.id === current.id && saved.version > current.version))
      ? saved
      : (current ?? source ?? { ...defaultPlanner(target), name: tr('服务查询规划') })
  const p = edit?.history[edit.index] ?? initial
  const dirty = !p.id || JSON.stringify(p) !== JSON.stringify(initial)
  const stale = !!edit && initial.version !== edit.base.version
  function patch(change: Partial<PlanningAgent>) {
    const history = [...(edit?.history.slice(0, edit.index + 1) ?? [initial]), { ...p, ...change }].slice(-50)
    update({ base: edit?.base ?? initial, history, index: history.length - 1 })
    setError('')
  }
  const issue = configProblem(state, p)
  const disabling =
    !!current &&
    current.channel !== 'manual' &&
    p.channel === 'manual' &&
    JSON.stringify({ ...current, channel: 'manual' }) === JSON.stringify(p)
  const select = (node: PlannerNode) => {
    pick(node)
    if (inspector.current && inspector.current.getBoundingClientRect().top > window.innerHeight - 150)
      inspector.current.scrollIntoView({ block: 'start' })
  }
  const save = (tryNow = false) =>
    run(async () => {
      const next = await api<PlanningAgent>('/planners', p)
      if (!isCurrent()) return
      tryAfterSave(tryNow ? next.version : undefined)
      ack(next)
      update(undefined)
      toast('已保存规划 Agent')
    })
  const remove = () =>
    run(async () => {
      if (!current || !confirm(tr('删除此规划 Agent？历史链路仍保留。'))) return
      await api('/planners/' + current.id, { version: p.version }, 'DELETE')
      if (!isCurrent()) return
      toast('已删除规划 Agent')
      navigateHash('planners/new?tab=config')
    })
  return (
    <>
      <div className="pl-bar pl-edit-actions">
        <span className="pl-pill" data-status={dirty ? 'warning' : 'done'}>
          {tr(locked ? '只读' : stale ? '配置已更新' : dirty ? '未保存' : '已保存')}
        </span>
        <span className="pl-edit-name">{p.name}</span>
        <div className="pl-flex" />
        {!locked && (
          <>
            <button
              className="icon-btn"
              aria-label={tr('撤销')}
              title={tr('撤销')}
              disabled={!edit?.index || busy}
              onClick={() => edit && update({ ...edit, index: edit.index - 1 })}
            >
              <Undo2 size={16} />
            </button>
            <button
              className="icon-btn"
              aria-label={tr('重做')}
              title={tr('重做')}
              disabled={!edit || edit.index === edit.history.length - 1 || busy}
              onClick={() => edit && update({ ...edit, index: edit.index + 1 })}
            >
              <Redo2 size={16} />
            </button>
            <button
              className="btn sm"
              disabled={!edit || busy}
              onClick={() => {
                update(undefined)
                setError('')
              }}
            >
              <RotateCcw size={14} />
              {tr(stale ? '重新载入' : '重置')}
            </button>
            {current && (
              <>
                <button
                  className="icon-btn"
                  aria-label={tr('复制规划')}
                  title={tr('复制规划')}
                  disabled={busy}
                  onClick={() => copyProfile(p, p.name + ' · ' + tr('副本'))}
                >
                  <Copy size={15} />
                </button>
                <button
                  className="icon-btn danger"
                  aria-label={tr('删除规划')}
                  title={tr(
                    current.channel === 'manual' ? '删除规划' : '请先切换到仅独立试跑，再删除规划 Agent。',
                  )}
                  disabled={busy || stale || current.channel !== 'manual'}
                  onClick={remove}
                >
                  <Trash2 size={15} />
                </button>
              </>
            )}
            <button
              className="btn primary"
              disabled={busy || !dirty || stale || (!!issue && !disabling)}
              onClick={() => save()}
            >
              <Save size={15} />
              {tr('保存规划')}
            </button>
          </>
        )}
      </div>
      {alert}
      {(stale || (issue && !disabling)) && (
        <div role="alert" className="pl-warning">
          <CircleAlert size={16} />
          {tr(stale ? '其他人已更新配置，请重新载入后再修改。' : issue!)}
        </div>
      )}
      <div className="pl-layout">
        <PlannerGraph state={state} profile={p} selected={selected} select={select} />
        <div ref={inspector} className="pl-inspector">
          <PlannerFields
            {...{ state, go, profile: p, patch, node: selected, select, locked: locked || busy || stale }}
          />
        </div>
      </div>
      {dirty && !locked && !issue && !stale && (
        <button className="pl-link pl-right" disabled={busy} onClick={() => save(true)}>
          {tr('保存并试跑')}
          <ArrowUpRight size={14} />
        </button>
      )}
      {current && !dirty && !locked && (
        <button className="pl-link pl-right" onClick={() => go('planners', current.id, 'trial')}>
          {tr('用此版本试跑')}
          <ArrowUpRight size={14} />
        </button>
      )}
    </>
  )
}

function Trial({
  current: p,
  state,
  go,
  locked,
  rows,
}: Props & { current: PlanningAgent; rows: PlannerRun[] }) {
  const tr = useT()
  const [text, setText] = useVisitState('planner.text', examples[0][1])
  const [pending, setPending] = useState<{ text: string; version: number; id: string }>()
  const [retry, setRetry] = useState<{ text: string; version: number; id: string }>()
  const { busy, run, isCurrent, alert } = useMutation()
  const stop = useMutation()
  const issue = configProblem(state, p)
  const start = () =>
    run(async () => {
      const request =
        retry && retry.text === text && retry.version === p.version
          ? retry
          : { text, version: p.version, id: crypto.randomUUID() }
      setPending(request)
      setRetry(request)
      try {
        const result = await api<{ sessionId: string; turnId: string }>('/planners/' + p.id + '/runs', {
          text: request.text,
          requestId: request.id,
          version: request.version,
        })
        if (isCurrent()) {
          setRetry(undefined)
          openPlannerTrace(result.sessionId, result.turnId, p.id)
        }
      } finally {
        if (isCurrent()) setPending(undefined)
      }
    })
  const live =
    pending &&
    rows.find(
      (r) =>
        r.trace.status === 'running' &&
        r.trace.source === 'studio' &&
        r.session.plannerTest?.requestId === pending.id,
    )
  return (
    <>
      <section className="panel pl-trial">
        <h2>
          <FlaskConical size={17} />
          {tr('试跑目标')} · v{pending?.version ?? p.version}
        </h2>
        <p>{tr('使用已保存的版本执行真实只读查询，结果保存在独立会话中，不向客户发送消息。')}</p>
        <div className="pl-bar">
          {examples.map(([label, value]) => (
            <button
              className="btn sm"
              disabled={busy || locked}
              key={label}
              aria-pressed={value === text}
              onClick={() => setText(value)}
            >
              {tr(label)}
            </button>
          ))}
        </div>
        <textarea
          aria-label={tr('试跑目标')}
          value={text}
          maxLength={1200}
          rows={3}
          onChange={(e) => setText(e.target.value)}
          disabled={busy || locked}
        />
        <div className="pl-bar">
          <small>
            {tr(
              p.modelId || p.reviewerId
                ? '将调用已配置的模型，可能产生费用。'
                : '仅本地规则和工具，不调用模型。',
            )}
          </small>
          <div className="pl-flex" />
          {live && !locked && (
            <button
              className="btn danger"
              disabled={stop.busy}
              onClick={() =>
                stop.run(async () => {
                  await api('/sessions/' + live.session.id + '/interrupt', { turnId: live.input.id })
                })
              }
            >
              <Square size={14} />
              {tr('停止试跑')}
            </button>
          )}
          <button
            className="btn primary"
            onClick={start}
            disabled={locked || !!issue || busy || !text.trim()}
          >
            {busy ? <LoaderCircle size={16} className="spin" /> : <Play size={15} />}
            {tr(busy ? '运行中' : '开始试跑')}
          </button>
        </div>
        {issue && <p className="pl-warning">{tr(issue)}</p>}
        {alert}
        {stop.alert}
      </section>
      {live ? (
        <PlannerTrace row={live} state={state} go={go} interactive={false} />
      ) : (
        <PlannerGraph
          state={state}
          profile={p}
          selected="goal"
          select={(node) => {
            go('planners', p.id, 'config')
            seedVisitState('planner.node', node)
          }}
        />
      )}
    </>
  )
}

export default function PlannerStudio(props: PageProps) {
  const tr = useT()
  const { state, id, go, user, sub } = props
  const tab = tabs.find(([k]) => k === sub)?.[0] ?? 'config'
  const locked = user?.role !== 'admin'
  const rows = useMemo(() => plannerHistory(state.sessions), [state.sessions])
  const profiles = state.planners ?? []
  // A deletion may reach the workspace stream before the HTTP acknowledgement.
  // The visit survives the editor disappearing, but leaving this page still
  // invalidates the receipt so it cannot redirect a later visit.
  const editor = useMutation()
  const [edit, update] = useVisitState<Edit | undefined>('planner.editor', undefined)
  const [fallback] = useVisitState('planner.target', tab === 'runs' ? undefined : profiles[0]?.id || 'new')
  const target = id ?? fallback
  const saved = profiles.find((p) => p.id === target)
  const params = new URLSearchParams(location.hash.split('?')[1])
  const focus = params.get('session'),
    turn = params.get('turn')
  const row = findRun(rows, target, focus, turn)
  const current = saved ?? (tab === 'runs' ? row?.trace.profile : undefined)
  const scope = target ? rows.filter((r) => r.trace.profile.id === target) : rows
  const ready = !!saved
  const needsSave =
    tab === 'config' &&
    (!saved || (!!edit && JSON.stringify(edit.history[edit.index]) !== JSON.stringify(saved)))
  const missing = !!target && target !== 'new' && !saved
  const archive = missing && tab === 'runs' && !!row
  return (
    <div className="page st pl-page">
      <header className="page-head">
        <div>
          <h1>{tr('规划 Agent')}</h1>
          <p>{tr('编排只读查询，核验结果，按话轮回放执行链路。')}</p>
        </div>
        {!locked && (
          <button className="btn" onClick={() => navigateHash('planners/new?tab=config', false, true)}>
            <Plus size={15} />
            {tr('新建规划')}
          </button>
        )}
      </header>
      <div className="pl-wrap">
        <div className="pl-bar pl-selector">
          <span className="pl-brand">
            <BrainCircuit size={18} />
          </span>
          <select
            aria-label={tr('选择规划 Agent')}
            value={target ?? ''}
            onChange={(e) => go('planners', e.target.value || undefined, tab)}
          >
            {tab === 'runs' && <option value="">{tr('全部规划')}</option>}
            {target === 'new' && <option value="new">{tr('新规划')}</option>}
            {missing && <option value={target}>{row?.trace.profile.name ?? tr('规划不存在')}</option>}
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · v{p.version}
              </option>
            ))}
          </select>
          {current && target && (
            <span className="pl-scope">{tr(archive ? '历史快照' : plannerChannels[current.channel])}</span>
          )}
          <div className="pl-flex" />
          <nav aria-label={tr('规划视图')}>
            {tabs.map(([key, label, Icon]) => (
              <button
                key={key}
                aria-pressed={tab === key}
                disabled={key === 'trial' && needsSave}
                title={key === 'trial' && needsSave ? tr('请先保存当前配置') : undefined}
                onClick={() =>
                  go('planners', key === 'runs' && !ready ? undefined : ready ? saved.id : undefined, key)
                }
              >
                <Icon size={15} />
                {tr(label)}
              </button>
            ))}
          </nav>
        </div>
        {tab === 'runs' ? (
          <>
            {row ? (
              <PlannerTrace key={row.session.id + '/' + row.input.id} row={row} state={state} go={go} />
            ) : (
              <div className="panel pl-blank">
                <Waypoints size={24} />
                <h2>{tr(focus || turn ? '找不到指定的规划链路' : '暂无执行记录')}</h2>
                <p>
                  {tr(
                    focus || turn
                      ? '请检查会话、话轮和规划是否匹配。'
                      : '试跑或接入对话后，可在这里查看每次决策和任务回执。',
                  )}
                </p>
                <button className="btn" onClick={() => go('planners', saved?.id, saved ? 'trial' : 'config')}>
                  {tr(saved ? '独立试跑' : '配置编排')}
                </button>
              </div>
            )}
            {row && !locked && (
              <button
                className="pl-link pl-right"
                onClick={() => copyProfile(row.trace.profile, row.trace.profile.name + ' · ' + tr('副本'))}
              >
                <Copy size={14} />
                {tr('从此版本复制配置')}
              </button>
            )}
            <RunBrowser rows={scope} active={row} />
          </>
        ) : missing && editor.busy ? (
          <div className="panel pl-blank" role="status">
            <LoaderCircle size={18} className="spin" />
            {tr('正在处理请求…')}
          </div>
        ) : missing || (!ready && (tab === 'trial' || locked)) ? (
          <section className="panel pl-blank">
            <BrainCircuit size={26} />
            <h2>{tr(missing ? '规划不存在' : '请先保存一个规划 Agent')}</h2>
            {editor.alert}
            {!locked && (
              <button className="btn primary" onClick={() => go('planners', undefined, 'config')}>
                {tr('配置编排')}
              </button>
            )}
          </section>
        ) : tab === 'trial' && saved ? (
          <Trial {...props} locked={locked} current={saved} rows={scope} />
        ) : (
          <Editor {...props} locked={locked} current={saved} edit={edit} update={update} mutation={editor} />
        )}
      </div>
    </div>
  )
}
