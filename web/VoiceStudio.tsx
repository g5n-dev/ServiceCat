import { useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, CircleAlert, Redo2, RotateCcw, Save, Undo2, Waypoints } from 'lucide-react'
import type { Agent, State } from '../shared'
import { defaultOrchestration, orchestrationProblem, mergeLabel, voiceCues } from '../voiceOrchestration'
import { defaultClarification } from '../clarification'
import { modelRouteIssue } from '../modelRouteRules'
import { api, toast, type PageProps } from './ui'
import { useT } from './i18n'
import { openVoicePath, useVisitState } from './navigation'
import { Toggle, useMutation } from './StudioControls'
import { VoiceStudioFields, type VoiceForm } from './VoiceStudioFields'
import { VoiceTrial, type Trial, trialPaths, recognitionLabels } from './VoiceTrial'
import { VoiceGraph, type VoiceMap, type VoiceNode } from './VoiceGraph'
import './studio.css'
import './voice-studio.css'

function mapOf(state: State, form: VoiceForm, trial: Trial | undefined, tr: (s: string) => string): VoiceMap {
  const { agent, config, enabled } = form
  const active = (kind: string) => state.models.find((m) => m.kind === kind && m.active)?.name
  const model = (id: string) => state.models.find((m) => m.id === id)?.name
  const path = trial?.path.path
  const recognition = trial?.path.recognition
  const uncertain = recognition === 'low' || recognition === 'conflict'
  const plain = path === 'plain'
  const merge = trial?.merge
  const double = enabled && (!trial || plain)
  const planned = plain || path === 'reads'
  const business = !!trial?.path.calls.length || path === 'business' || path === 'reads'
  const main = agent.modelId ? model(agent.modelId) : enabled ? undefined : active('chat')
  const skipped = !double || merge?.reason === 'no_signal' || merge?.cancelled
  const signals = trial && double ? merge?.hits.length : config.signals.length
  const delay = Number.isFinite(config.delayMs) ? config.delayMs + ' ms' : '—'
  const limit = enabled ? config.historyLimit : 15
  const threshold = (agent.clarification ?? defaultClarification).minConfidence
  const flow = state.flows.find((f) => f.id === agent.flowId)
  return {
    input: {
      text: active('asr') || tr('浏览器识别'),
      note: recognition ? tr(recognitionLabels[recognition]) : 'ASR · ' + tr('打断策略'),
      state: uncertain ? 'warn' : trial ? 'active' : 'configured',
    },
    context: {
      text: trial
        ? tr(trialPaths[trial.path.path])
        : tr('历史消息') + ' × ' + (Number.isFinite(limit) ? limit : '—'),
      note: tr('识别阈值') + ' ' + (Number.isFinite(threshold) ? Math.round(100 * threshold) + '%' : '—'),
      state: uncertain ? 'warn' : trial ? 'active' : 'configured',
    },
    reflex: {
      forwarded: trial ? double && merge?.reason === 'bridged' : undefined,
      text: config.reflexModelId ? (model(config.reflexModelId) ?? tr('模型不可用')) : tr('本地信号判断'),
      note: !enabled
        ? tr('未启用')
        : trial && !double
          ? tr('已跳过')
          : merge?.cancelled
            ? tr('已取消')
            : tr(merge && double ? '信号命中' : '接话信号') +
              ' ' +
              signals +
              ' / ' +
              (double && trial ? config.signals.length : voiceCues.length),
      state: !enabled
        ? 'disabled'
        : skipped
          ? 'skipped'
          : !trial
            ? 'configured'
            : merge?.fallback
              ? 'warn'
              : 'active',
    },
    planner: {
      text: main ?? tr(enabled ? '请选择主模型' : '本地规则'),
      note: trial
        ? planned
          ? trial.planner + ' ms'
          : tr('已跳过')
        : agent.modelRoute
          ? tr('并行') + ' × ' + (agent.modelRoute.alternatives.length + 1)
          : tr('正式回答'),
      state: trial ? (planned ? 'active' : 'skipped') : main || !enabled ? 'configured' : 'warn',
    },
    business: {
      text: trial
        ? trial.path.calls.join(' · ') || tr(path === 'reads' ? '模型辅助只读查询' : '未调用工具')
        : flow?.name || tr('意图自动路由'),
      note: trial
        ? tr(!business ? '已跳过' : trial.path.approval ? '需审批' : '按策略执行')
        : tr('授权能力') + ' × ' + agent.capabilityIds.length,
      state: !trial ? 'conditional' : business ? 'active' : 'skipped',
    },
    merge: {
      text:
        double && merge
          ? tr(mergeLabel(merge.reason, config.delivery))
          : tr(
              double ? '择时接话' : uncertain ? '转写待确认' : path === 'control' ? '不新增播报' : '常规回复',
            ),
      note: double ? tr('等待') + ' ' + delay : tr('业务规则优先'),
      state: trial ? (path === 'control' ? 'skipped' : 'active') : 'configured',
    },
    output: {
      text: active('tts') ?? tr('浏览器朗读'),
      note:
        path === 'control'
          ? tr('已跳过')
          : double && config.delivery === 'early'
            ? tr('分段播报')
            : tr('整句播报'),
      state: path === 'control' ? 'skipped' : trial ? 'active' : 'configured',
    },
  }
}

const defaults = (agent: Agent): VoiceForm => ({
  agent,
  config: agent.voiceOrchestration ?? defaultOrchestration,
  enabled: !!agent.voiceOrchestration,
})
type Edit = { base: Agent; steps: VoiceForm[]; index: number }
export default function VoiceStudio(props: PageProps) {
  const { state, id, go } = props
  const tr = useT()
  const [target] = useVisitState(
    'voice.target',
    id || (state.agents.find((a) => a.enabled) ?? state.agents[0])?.id,
  )
  const current = state.agents.find((a) => a.id === target)
  if (!current)
    return (
      <div className="page">
        <h1>{tr('语音编排')}</h1>
        <p>{tr('智能体不存在')}</p>
        <button className="btn" onClick={() => go('agents')}>
          <ArrowLeft size={15} />
          {tr('全部智能体')}
        </button>
      </div>
    )
  return <Studio {...props} current={current} />
}

function Studio({ state, current, user, go }: PageProps & { current: Agent }) {
  const tr = useT()
  const [edit, retain] = useVisitState<Edit | undefined>('voice.edit', undefined)
  const [selected, select] = useVisitState<VoiceNode>('voice.node', 'reflex')
  const [trial, show] = useState<Trial>()
  const editor = useRef<HTMLDivElement>(null)
  const graph = useRef<HTMLElement>(null)
  const { run, alert, busy, isCurrent, setError } = useMutation()
  const locked = user?.role !== 'admin'
  const initial = useMemo(() => defaults(current), [current])
  const form = edit?.steps[edit.index] ?? initial
  const base = edit?.base ?? current
  const { agent, config, enabled } = form
  const draft = { ...agent, voiceOrchestration: enabled ? config : undefined }
  const latest = state.sessions
    .filter(
      (s) =>
        s.agentId === agent.id &&
        ['sim', 'voice', 'phone', 'avatar'].includes(s.channel) &&
        s.messages.some((m) => m.role === 'user' && !m.inherited),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  const stale = !!edit && JSON.stringify(current) !== JSON.stringify(base)
  const dirty = !!edit && JSON.stringify(draft) !== JSON.stringify(base)
  const chats = new Set(state.models.filter((m) => m.kind === 'chat').map((m) => m.id))
  const min = (agent.clarification ?? defaultClarification).minConfidence
  const problem = orchestrationProblem(draft, chats)
  const routeIssue = modelRouteIssue(draft, chats)
  const invalidConfidence = !Number.isFinite(min) || min < 0 || min > 1
  const issue = invalidConfidence ? '识别置信度须在 0 至 1 之间' : (problem?.message ?? routeIssue)
  const issueNode = invalidConfidence ? 'input' : (problem?.target ?? 'planner')
  // A first preview can run before any provider is connected.
  const previewBlocked =
    stale || invalidConfidence || !!routeIssue || (!!problem && problem.target !== 'planner')
  const validTrial = trial && !previewBlocked && trial.form === form ? trial : undefined
  const nodes = mapOf(state, form, validTrial, tr)
  function change(next?: Edit) {
    show(undefined)
    setError('')
    retain(next)
  }
  function patch(part: Partial<VoiceForm>) {
    if (locked || busy) return
    const steps = [...(edit?.steps.slice(0, edit.index + 1) ?? [initial]), { ...form, ...part }].slice(-41)
    change({ base, steps, index: steps.length - 1 })
  }
  function save() {
    if (!dirty || stale || locked || issue) return
    void run(async () => {
      await api('/agents', { ...draft, voiceOrchestration: enabled ? config : null, previous: base })
      if (!isCurrent()) return
      change()
      toast('语音编排已保存')
    })
  }
  function focus(key: VoiceNode) {
    select(key)
    const element = editor.current
    if (element && element.getBoundingClientRect().top > window.innerHeight - 140)
      element.scrollIntoView({ block: 'start' })
  }
  return (
    <div className="page vs-page st">
      <div className="vs-wrap">
        <header className="page-head">
          <div>
            <h1>{tr('语音编排')}</h1>
            <p>{tr('选择节点调整接话、回答与播报。先预演，再保存到智能体。')}</p>
          </div>
          <div className="vs-actions">
            <button
              className="btn"
              disabled={!latest}
              title={latest?.name ?? tr('暂无语音会话')}
              onClick={() => latest && openVoicePath(latest.id)}
            >
              <Waypoints size={15} />
              {tr('运行链路图')}
              <ArrowUpRight size={14} />
            </button>
            <button
              className="btn primary"
              onClick={save}
              disabled={busy || locked || !dirty || !!issue || stale}
            >
              <Save size={15} />
              {tr('保存编排')}
            </button>
          </div>
        </header>
        <div className="vs-toolbar" inert={busy}>
          <select
            aria-label={tr('选择智能体')}
            value={agent.id}
            onChange={(e) => go('agents', e.target.value, 'orchestration')}
          >
            {state.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.enabled ? '' : tr('（已停用）')}
              </option>
            ))}
          </select>
          <Toggle checked={enabled} disabled={locked} onChange={(enabled) => patch({ enabled })}>
            {tr('双路协作')}
          </Toggle>
          <span className="vs-indicator" data-dirty={dirty}>
            {tr(locked ? '只读' : dirty ? '有未保存的修改' : enabled ? '双路已配置' : '常规路径')}
          </span>
          <div className="vs-history">
            <button
              className="icon-btn"
              aria-label={tr('撤销修改')}
              title={tr('撤销修改')}
              disabled={!edit?.index || locked}
              onClick={() => edit && change({ ...edit, index: edit.index - 1 })}
            >
              <Undo2 size={16} />
            </button>
            <button
              className="icon-btn"
              aria-label={tr('重做修改')}
              title={tr('重做修改')}
              disabled={!edit || locked || edit.index === edit.steps.length - 1}
              onClick={() => edit && change({ ...edit, index: edit.index + 1 })}
            >
              <Redo2 size={16} />
            </button>
            <button className="btn sm" disabled={!edit} onClick={() => change()}>
              <RotateCcw size={14} />
              {tr(stale ? '载入最新配置' : '还原配置')}
            </button>
          </div>
        </div>
        {alert}
        {stale && (
          <p className="st-error" role="alert">
            {tr('智能体配置已更新，请先核对草稿再载入最新配置。')}
          </p>
        )}
        {issue && (
          <div className="st-warning" role="alert">
            <CircleAlert size={15} />
            {tr(issue)}
            {!chats.size && issueNode === 'planner' ? (
              <button className="vs-link" onClick={() => go('models', undefined, 'chat')}>
                {tr('接入对话模型')}
                <ArrowUpRight size={14} />
              </button>
            ) : (
              <button className="vs-link" onClick={() => focus(issueNode)}>
                {tr('定位节点')}
              </button>
            )}
          </div>
        )}
        <VoiceGraph
          ref={graph}
          nodes={nodes}
          selected={selected}
          onSelect={focus}
          label={validTrial ? '预演路径' : '配置编排图'}
          direct={!!validTrial && ['restricted', 'clarify'].includes(validTrial.path.path)}
        />
        <div className="vs-bottom" ref={editor} inert={busy}>
          <VoiceStudioFields
            state={state}
            go={go}
            form={form}
            selected={selected}
            patch={patch}
            locked={locked}
          />
          <VoiceTrial
            form={form}
            trial={validTrial}
            show={show}
            busy={previewBlocked}
            viewPath={() => graph.current?.scrollIntoView({ block: 'start' })}
          />
        </div>
      </div>
    </div>
  )
}
