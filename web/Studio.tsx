import WorkspaceHistory from './WorkspaceHistory'
import { compareInterruptions, restoreInterruption } from '../interruptionReplay'
import { intentGroup, intentTab } from './workspaceMenu'
import { useT } from './i18n'
import { navigateHash, seedVisitState, updateVisitState, useVisitState, visit } from './navigation'
import type { DiscoveryChoices, DiscoveryDraft } from './IntentDiscovery'
import { DiscoveryLibrary } from './DiscoveryLibrary'
import { lazy, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import {
  Activity,
  ArrowUpRight,
  BookOpen,
  Bot,
  Braces,
  Check,
  ChevronRight,
  CircleDot,
  CloudUpload,
  Copy,
  CornerDownRight,
  FileClock,
  Fingerprint,
  FlaskConical,
  GitBranch,
  History,
  KeyRound,
  ListFilter,
  ListOrdered,
  LockKeyhole,
  Network,
  Plus,
  Save,
  ShieldCheck,
  Target,
  Undo2,
  PackageSearch,
  Headset,
  LayoutTemplate,
} from 'lucide-react'
import type { Agent, IntentRule, Policy, Version } from '../shared.ts'
import { api, ApiError, Modal, toast } from './ui'
import { additionalBadCases } from '../badcases'
import { matchesTerm } from '../intentTerms'
import {
  Remove,
  Preview,
  Risk,
  SearchField,
  Toggle,
  riskLabels,
  uid,
  useMutation,
  type StudioProps,
} from './StudioControls'
import { question } from './adminData'
import { Capabilities } from './Capabilities'
import { FlowStudio } from './FlowStudio'
import { IntentPriority, ParentHelp, ParentSelect } from './IntentPriority'
import { TopicControl, topicError, savedTopic } from './TopicControl'
import './studio.css'
const AvatarPolicy = lazy(() => import('./AvatarPolicy'))
const ReleaseProcess = lazy(() => import('./ReleaseProcess'))

export function Studio(props: StudioProps) {
  const key = props.page + (props.id || '')
  function dismissDetail() {
    if (!props.id) return
    const list = props.page + (props.sub ? '?tab=' + encodeURIComponent(props.sub) : '')
    const previous = visit()?.previous
    // Reuse an existing list visit where possible, preserving its searches and scroll.
    if (
      (props.page === 'intents' && previous?.startsWith('#quality/') && previous.endsWith('?tab=metrics')) ||
      (props.page === 'intents' &&
        previous?.startsWith('#evaluations') &&
        previous.endsWith('?tab=evidence')) ||
      (props.page === 'intents' && previous === '#insights?tab=discovery') ||
      previous === '#' + list ||
      (!props.sub && previous?.startsWith('#' + props.page + '?tab='))
    )
      history.back()
    else navigateHash(list, true)
  }
  switch (props.page) {
    case 'agents':
      return <Agents key={key} {...props} dismissDetail={dismissDetail} />
    case 'intents':
      return <Intents key={key} {...props} dismissDetail={dismissDetail} />
    case 'flow':
      return <FlowStudio key={key} {...props} />
    case 'capabilities':
      return <Capabilities key={key} {...props} dismissDetail={dismissDetail} />
    case 'policies':
      if (props.sub === 'avatar') return <AvatarPolicy {...props} />
      if (props.sub === 'release') return <ReleaseProcess key={key} {...props} />
      return <Policies key={key} {...props} />
    case 'deployment':
      if (props.sub === 'history') return <WorkspaceHistory {...props} />
      return <Deployment key={key} {...props} />
  }
}

const templates = [
  {
    icon: PackageSearch,
    name: '物流跟踪助手',
    description: '查询订单、包裹位置和预计送达时间，遇到异常转交人工。',
    prompt:
      '先核实订单号。只根据查询结果说明物流进度，不承诺未经确认的送达时间。遇到物流异常或用户急需介入时转人工。',
    capabilityIds: ['order.query', 'logistics.query', 'human.transfer'],
  },
  {
    icon: BookOpen,
    name: '知识问答助手',
    description: '根据已维护的业务资料解答客户问题，缺少依据时请求人工协助。',
    prompt:
      '仅依据知识库中的明确事实回复用户。资料不足时说明还需确认的内容，询问用户是否需要人工协助。不要推测业务条款。',
    capabilityIds: ['knowledge.query', 'human.transfer'],
  },
  {
    icon: Headset,
    name: '售后服务助手',
    description: '查询订单、协助申请退款。变更提交前须经过人工审批。',
    prompt:
      '先了解售后诉求并核对订单号。明确告知退款需要人工审核，以任务结果为准。请勿承诺未经确认的到账日期或金额。',
    capabilityIds: ['order.query', 'order.refund', 'human.transfer'],
  },
]

type AgentForm = { draft: Agent; previous: Agent | null }
function Agents({ state, go, id, sub, onSub, dismissDetail }: StudioProps & { dismissDetail: () => void }) {
  const tr = useT()
  const [fromConnector] = useVisitState('connector.capability', '')

  const [pending, retain] = useVisitState<AgentForm | undefined>('agent.editor.' + (id || ''), undefined)
  const setEdit = (agent?: Agent) =>
    retain(
      agent ? { draft: agent, previous: state.agents.find((a) => a.id === agent.id) ?? null } : undefined,
    )
  const edit = pending?.draft ?? state.agents.find((a) => a.id === id)
  const [q, setQ] = useVisitState('studio.query', '')
  const [status, setStatus] = useState(sub === 'enabled' || sub === 'disabled' ? sub : 'all')
  const list = state.agents.filter(
    (a) =>
      (status === 'all' || a.enabled === (status === 'enabled')) &&
      [a.name, a.description, a.id].join(' ').toLowerCase().includes(q.trim().toLowerCase()),
  )
  return (
    <div className="page st">
      <header className="page-head">
        <div>
          <h1>{tr('智能体')}</h1>
          <p>{tr('配置对话角色、模型和业务权限。')}</p>
        </div>
        <button
          className="btn primary"
          onClick={() =>
            setEdit({
              id: uid('agent'),
              name: '',
              description: '',
              prompt: '你是专业的客服助手。根据已知事实回复，必要时向客户追问。',
              knowledge: '',
              modelId: '',
              capabilityIds: [],
              enabled: true,
              flowId: '',
            })
          }
        >
          <Plus size={16} />
          {tr('新建智能体')}
        </button>
      </header>
      <div className="st-toolbar">
        <div className="st-tabs">
          {[
            ['all', tr('全部')],
            ['enabled', tr('已启用')],
            ['disabled', tr('已停用')],
          ].map(([key, label]) => (
            <button
              key={key}
              aria-pressed={status === key}
              onClick={() => {
                setStatus(key)
                onSub?.(key)
              }}
            >
              {tr(label)}
              <small>
                {state.agents.filter((a) => key === 'all' || a.enabled === (key === 'enabled')).length}
              </small>
            </button>
          ))}
        </div>
        <SearchField value={q} onChange={setQ} placeholder={tr('搜索智能体')} />
      </div>
      <div className="st-agent-grid">
        {list.map((a) => {
          const model = state.models.find((m) =>
            a.modelId ? m.id === a.modelId : m.kind === 'chat' && m.active,
          )
          const flow = state.flows.find((f) => f.id === a.flowId)
          const sessions = state.sessions.filter((s) => s.agentId === a.id)
          return (
            <article className="panel st-agent" key={a.id}>
              <button className="st-agent-main" onClick={() => setEdit(a)}>
                <span className="st-line">
                  <span className="st-identity">
                    <span className="st-icon">
                      <Bot size={23} />
                    </span>
                    <b>{a.name}</b>
                  </span>
                  <span className={a.enabled ? 'tag green' : 'tag'}>
                    {a.enabled ? tr('已启用') : tr('已停用')}
                  </span>
                </span>
                <span className="st-description">{a.description || tr('暂无简介')}</span>
                <span className="st-agent-data">
                  <Braces size={15} />
                  {tr('对话模型')}
                  <span>{model?.name || (a.modelId ? tr('模型不可用') : tr('本地规则'))}</span>
                </span>
                <span className="st-agent-data">
                  <GitBranch size={15} />
                  {tr('编排流程')}
                  <span>{flow?.name || (a.flowId ? tr('流程不可用') : tr('意图自动路由'))}</span>
                </span>
                <span className="st-agent-data">
                  <KeyRound size={15} />
                  {tr('授权能力')}
                  <span>
                    {a.capabilityIds.length} {tr('项')}
                  </span>
                </span>
                {a.topic?.enabled && (
                  <span className="st-agent-data">
                    <Target size={15} />
                    {tr('主题约束')}
                    <span>
                      {a.topic.roots
                        .map((id) => state.rules.find((r) => r.id === id)?.name || id)
                        .join(' · ')}
                    </span>
                  </span>
                )}
              </button>
              <footer className="st-line">
                <span className="st-muted">
                  <Activity size={14} />
                  {sessions.length} {tr('次会话')}
                </span>
                <div className="st-actions">
                  <button
                    className="icon-btn"
                    title={tr('复制智能体')}
                    aria-label={tr('复制智能体')}
                    onClick={() =>
                      setEdit({ ...a, id: uid('agent'), name: a.name + ' 副本', enabled: false })
                    }
                  >
                    <Copy size={15} />
                  </button>
                  <button className="btn sm" onClick={() => go('quality', a.id, 'scripts')}>
                    {tr('话术')}
                  </button>
                  <button className="btn sm" onClick={() => setEdit(a)}>
                    {tr('配置')}
                  </button>
                  <button className="btn sm" disabled={!a.enabled} onClick={() => go('simulator', a.id)}>
                    <FlaskConical size={14} />
                    {tr('仿真')}
                  </button>
                </div>
              </footer>
            </article>
          )
        })}
      </div>
      {!list.length && <div className="st-empty">{tr('没有符合条件的智能体')}</div>}
      {!q && status === 'all' && (
        <section className="st-templates">
          <h3>
            <LayoutTemplate size={17} />
            {tr('从模板创建')}
          </h3>
          <div className="panel">
            {templates.map(({ icon: Icon, ...template }) => (
              <button
                key={template.name}
                onClick={() =>
                  setEdit({
                    ...template,
                    id: uid('agent'),
                    knowledge: '',
                    modelId: '',
                    enabled: false,
                    capabilityIds: template.capabilityIds.filter((id) =>
                      state.capabilities.some((c) => c.id === id && c.kind === 'builtin'),
                    ),
                  })
                }
              >
                <span className="st-icon">
                  <Icon size={19} />
                </span>
                <span>
                  <b>{tr(template.name)}</b>
                  <small>{tr(template.description)}</small>
                </span>
                <span className="st-muted">
                  {template.capabilityIds.length} {tr('项内置能力')}
                </span>
                <span className="st-link">
                  {tr('使用模板')}
                  <ArrowUpRight size={14} />
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
      {edit && (
        <AgentEditor
          agent={edit}
          previous={pending ? pending.previous : edit}
          focusCapability={fromConnector}
          state={state}
          go={go}
          retain={retain}
          onClose={() => {
            setEdit(undefined)
            if (fromConnector && visit()?.previous?.startsWith('#capabilities')) return history.back()
            dismissDetail()
          }}
        />
      )}
    </div>
  )
}

function AgentEditor({
  agent,
  previous,
  focusCapability,
  retain,
  state,
  onClose,
  go,
}: Pick<StudioProps, 'state' | 'go'> & {
  agent: Agent
  focusCapability: string
  previous: Agent | null
  retain: (form: AgentForm) => void
  onClose: () => void
}) {
  const tr = useT()

  const [draft, set] = useState(agent)
  const [base] = useState(previous)
  const [tab, setTab] = useState(focusCapability ? 'access' : 'base')
  const { run, busy, alert, isCurrent } = useMutation()
  // A list update can precede the DELETE response. Keep the original
  // editor and its mutation mounted until the receipt closes this visit.
  const removed = !!base && !state.agents.some((a) => a.id === agent.id)
  const update = (data: Partial<Agent>) => set({ ...draft, ...data })
  const active = state.models.find((m) => m.kind === 'chat' && m.active)
  const selectedFlow = state.flows.find((f) => f.id === draft.flowId)
  const invalidTopic = topicError(draft.topic, state.rules)
  const unauthorized = selectedFlow?.nodes.filter(
    (n) => n.type === 'capability' && n.value && !draft.capabilityIds.includes(n.value),
  )
  return (
    <Modal title={base ? tr('智能体配置') : tr('新建智能体')} width={610} onClose={onClose}>
      <form
        className="st st-form"
        aria-busy={busy}
        inert={busy}
        onSubmit={(e) => {
          e.preventDefault()
          if (removed) return
          if (!draft.name.trim()) {
            setTab('base')
            return
          }
          if (invalidTopic) {
            setTab('topic')
            return
          }
          run(async () => {
            await api('/agents', {
              ...draft,
              name: draft.name.trim(),
              topic: savedTopic(draft.topic),
              previous: base,
            })
            if (!isCurrent()) return
            toast('已保存智能体')
            onClose()
          })
        }}
      >
        <div className="st-tabs st-agent-tabs">
          <button type="button" aria-pressed={tab === 'base'} onClick={() => setTab('base')}>
            <Bot size={15} />
            {tr('基础配置')}
          </button>
          <button type="button" aria-pressed={tab === 'knowledge'} onClick={() => setTab('knowledge')}>
            <BookOpen size={15} />
            {tr('角色与知识')}
          </button>
          <button type="button" aria-pressed={tab === 'access'} onClick={() => setTab('access')}>
            <KeyRound size={15} />
            {tr('能力授权')} <small>{draft.capabilityIds.length}</small>
          </button>
          <button type="button" aria-pressed={tab === 'topic'} onClick={() => setTab('topic')}>
            <Target size={15} />
            {tr('主题约束')}
          </button>
        </div>
        {tab === 'topic' && (
          <TopicControl topic={draft.topic} rules={state.rules} update={(topic) => update({ topic })} />
        )}
        {tab === 'base' && (
          <>
            <label className="field">
              {tr('名称')}
              <input
                data-initial-focus
                required
                value={draft.name}
                placeholder={tr('例如 订单助手')}
                onChange={(e) => update({ name: e.target.value })}
              />
            </label>
            <label className="field">
              {tr('简介')}
              <textarea
                rows={2}
                value={draft.description}
                onChange={(e) => update({ description: e.target.value })}
              />
            </label>
            <label className="field">
              {tr('对话模型')}
              <select value={draft.modelId} onChange={(e) => update({ modelId: e.target.value })}>
                <option value="">
                  {tr('跟随默认 ·')} {active?.name || tr('本地规则')}
                </option>
                {state.models
                  .filter((m) => m.kind === 'chat')
                  .map((m) => (
                    <option value={m.id} key={m.id}>
                      {m.name} · {m.model}
                    </option>
                  ))}
              </select>
            </label>
            <label className="field">
              {tr('编排流程')}
              <select value={draft.flowId || ''} onChange={(e) => update({ flowId: e.target.value })}>
                <option value="">{tr('意图自动路由')}</option>
                {state.flows.map((f) => (
                  <option value={f.id} key={f.id}>
                    {f.name}
                    {f.enabled ? '' : tr('（已停用）')}
                  </option>
                ))}
              </select>
            </label>
            {!state.models.some((m) => m.kind === 'chat') && (
              <span className="st-muted">
                {tr('可在模型接入页添加对话模型。')}
                <button
                  type="button"
                  className="st-link"
                  onClick={() => {
                    // Commit the in-memory draft before navigation unmounts this visit.
                    flushSync(() => retain({ draft, previous: base }))
                    go('models')
                  }}
                >
                  {tr('去配置')}
                  <ArrowUpRight size={14} />
                </button>
              </span>
            )}
            <Toggle checked={draft.enabled} onChange={(enabled) => update({ enabled })}>
              {tr('启用智能体')}
            </Toggle>
          </>
        )}
        {tab === 'knowledge' && (
          <>
            <label className="field">
              {tr('系统提示词')}
              <textarea
                rows={5}
                value={draft.prompt}
                placeholder={tr('描述身份、语气、处理原则和限制')}
                onChange={(e) => update({ prompt: e.target.value })}
              />
            </label>
            <label className="field">
              {tr('业务知识')}
              <textarea
                rows={8}
                value={draft.knowledge}
                placeholder={tr('输入运费规则、售后条款或常见问题等可供回复引用的资料')}
                onChange={(e) => update({ knowledge: e.target.value })}
              />
            </label>
            <p className="st-muted">{tr('请勿填写凭证或客户隐私。角色和知识可能随请求发送到选定模型。')}</p>
          </>
        )}
        {tab === 'access' && (
          <>
            <p className="st-muted">{tr('仅勾选该智能体需要的能力。授权仍受全局审批策略约束。')}</p>
            <div className="st-perms">
              {[...state.capabilities]
                .sort((a, b) => Number(b.id === focusCapability) - Number(a.id === focusCapability))
                .map((c) => {
                  const checked = draft.capabilityIds.includes(c.id)
                  return (
                    <label className="st-line" key={c.id}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          update({
                            capabilityIds: checked
                              ? draft.capabilityIds.filter((k) => k !== c.id)
                              : [...draft.capabilityIds, c.id],
                          })
                        }
                      />
                      <span>
                        {c.name}
                        {!c.enabled && tr('（已停用）')}
                        <code>{c.id}</code>
                      </span>
                      <Risk value={c.risk} />
                    </label>
                  )
                })}
            </div>
          </>
        )}
        {!!unauthorized?.length && (
          <p className="st-warning">
            {tr('当前流程中的')}
            {unauthorized.map((n) => '「' + n.label + '」').join('、')}
            {tr('未获授权，运行时将受限。')}
          </p>
        )}
        {!!invalidTopic && (
          <div className="st-error" role="alert">
            {tr(invalidTopic)}
            {tab !== 'topic' && (
              <button type="button" className="st-link" onClick={() => setTab('topic')}>
                {tr('主题约束')}
              </button>
            )}
          </div>
        )}
        {alert}
        <footer className="st-submit">
          {removed && <span role="status">{tr('智能体已移除')}</span>}
          {base && (
            <Remove
              path={'/agents/' + encodeURIComponent(agent.id)}
              name={agent.name}
              onClose={onClose}
              disabled={removed}
            />
          )}
          <button type="button" className="btn" onClick={onClose}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={busy || removed || !draft.name.trim() || !!invalidTopic}>
            <Save size={15} />
            {tr('保存智能体')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

function newRule(): IntentRule {
  return {
    id: uid('rule'),
    type: '',
    name: '',
    keywords: [],
    enabled: true,
    priority: 50,
    risk: 'low',
    capabilityId: '',
  }
}

// Runtime keyword matching ignores case. Keep the existing spelling and order.
function mergeExpressions(values: string[]) {
  const unique = new Map<string, string>()
  for (const item of values) {
    const word = item.trim()
    const key = word.toLowerCase()
    if (word && !unique.has(key)) unique.set(key, word)
  }
  return [...unique.values()]
}

function Intents({ state, go, id, sub, onSub, dismissDetail }: StudioProps & { dismissDetail: () => void }) {
  const tr = useT()
  const [fromConnector] = useVisitState('connector.capability', '')
  const cap = state.capabilities.find((c) => c.id === fromConnector)
  const [discovery] = useVisitState<DiscoveryDraft | undefined>('discovery.draft', undefined)
  const [library, openLibrary] = useVisitState('discovery.library.ruleId', '')
  const assets = state.intentDiscovery?.assets ?? []
  const linked = new Set(assets.map((a) => a.rule.id))
  function returnToDiscovery() {
    seedVisitState('discovery.draft', undefined)
    if (visit()?.previous === '#insights?tab=discovery') history.back()
    else navigateHash('insights?tab=discovery', true)
  }

  const [priorityFromDiscovery] = useVisitState<{ agentId: string; text: string } | undefined>(
    'discovery.priority',
    undefined,
  )
  const [managing, manage] = useState(!!priorityFromDiscovery)
  const source =
    !discovery && id?.startsWith('new.')
      ? state.sessions.find((s) => s.intents.some((i) => i.id === id.slice(4)))
      : undefined
  const example =
    source &&
    question(
      source,
      source.intents.find((i) => i.id === id!.slice(4))!,
    )
  const [edit, setEdit] = useState<IntentRule | undefined>(() => {
    if (discovery) {
      if (id === 'new.discovery') return { ...newRule(), name: discovery.title.trim(), enabled: false }
      // An ID that disappeared must never redirect the merge to a different rule's type.
      return state.rules.find((r) => r.id === id)
    }
    if (cap && !id) return { ...newRule(), capabilityId: cap.id, risk: cap.risk }
    if (source) return newRule()
    return state.rules.find((r) => r.id === id || r.type === id)
  })
  const [q, setQ] = useVisitState('studio.query', '')
  const [group, setGroup] = useState(intentGroup(sub))
  const groups = [...new Set(state.rules.map((r) => r.type.split('.')[0]))]
  const rules = state.rules
    .filter(
      (r) =>
        (!group || r.type.split('.')[0] === group) &&
        [r.name, r.type, ...r.keywords].join(' ').toLowerCase().includes(q.trim().toLowerCase()),
    )
    .sort((a, b) => b.priority - a.priority)
  return (
    <div className="page st">
      <header className="page-head">
        <div>
          <h1>{tr('意图工作室')}</h1>
          <p>{tr('按优先级匹配用户表达，将需求路由到已授权的能力。')}</p>
        </div>
        <div className="st-actions ip-actions">
          <button className="btn" onClick={() => manage(true)} disabled={!state.rules.length}>
            <ListOrdered size={16} />
            {tr('优先级管理')}
          </button>
          <button className="btn primary" onClick={() => setEdit(newRule())}>
            <Plus size={16} />
            {tr('新建意图')}
          </button>
        </div>
      </header>
      <div className="st-split">
        <div className="panel st-list">
          <div className="st-toolbar">
            <SearchField placeholder={tr('搜索意图或关键词')} value={q} onChange={setQ} />
            <label className="st-filter">
              <ListFilter size={15} />
              <select
                aria-label={tr('意图分组')}
                value={group}
                onChange={(e) => {
                  setGroup(e.target.value)
                  onSub?.(intentTab(e.target.value))
                }}
              >
                <option value="">{tr('全部分组')}</option>
                {groups.map((g) => (
                  <option value={g} key={g}>
                    {g}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {rules.map((rule) => {
            const cap = state.capabilities.find((c) => c.id === rule.capabilityId)
            const parent = state.rules.find((r) => r.id === rule.parentId)
            return (
              <div key={rule.id} className="dl-row">
                <button className="st-rule" onClick={() => setEdit(rule)}>
                  <span className="st-order" title={tr('优先级')}>
                    {rule.priority}
                  </span>
                  <span className="st-rule-main">
                    <span className="st-actions">
                      <b>{rule.name}</b>
                      {!rule.enabled && <span className="tag">{tr('已停用')}</span>}
                      <Risk value={rule.risk} />
                    </span>
                    <code>{rule.type}</code>
                    <span className="ip-mobile-rank">
                      {tr('优先级')} {rule.priority}
                    </span>
                    {parent && (
                      <span className="ip-parent" title={parent.type}>
                        <CornerDownRight size={13} />
                        {tr('父意图')} · {parent.name}
                      </span>
                    )}
                    <span className="st-kws">
                      {rule.keywords.slice(0, 4).map((k) => (
                        <span className="tag" key={k}>
                          {k}
                        </span>
                      ))}
                      {rule.keywords.length > 4 && <span>+{rule.keywords.length - 4}</span>}
                    </span>
                  </span>
                  <span className="st-rule-map">
                    <Network size={15} />
                    {cap?.name || tr('未映射')}
                    {cap && !cap.enabled && tr('（已停用）')}
                  </span>
                  <ChevronRight size={16} />
                </button>
                {linked.has(rule.id) && (
                  <button
                    className="dl-link"
                    onClick={() => {
                      seedVisitState('discovery.library.' + rule.id + '.rule', rule.id)
                      openLibrary(rule.id)
                    }}
                  >
                    <BookOpen size={14} />
                    {tr('关联案例')}
                  </button>
                )}
              </div>
            )
          })}
          {!rules.length && <div className="st-empty">{tr('没有符合条件的意图')}</div>}
        </div>
        <div className="st-aside panel">
          <Preview state={state} />
        </div>
      </div>
      {library && (
        <DiscoveryLibrary
          state={state}
          go={go}
          initialRule={library}
          assets={assets}
          onClose={() => openLibrary('')}
        />
      )}
      {managing && (
        <IntentPriority
          state={state}
          initial={priorityFromDiscovery}
          onClose={() => {
            if (priorityFromDiscovery && visit()?.previous === '#insights?tab=discovery')
              return history.back()
            manage(false)
          }}
        />
      )}
      {discovery && !edit && (
        <Modal title={tr('来自意图发现')} onClose={returnToDiscovery}>
          <div className="st-stack">
            <p>{tr('目标意图已变更或移除，请返回意图发现重新选择。')}</p>
            <button className="btn" onClick={returnToDiscovery}>
              {tr('返回意图发现')}
            </button>
          </div>
        </Modal>
      )}
      {edit && (
        <RuleEditor
          rule={edit}
          go={go}
          state={state}
          example={example}
          discovery={discovery}
          onClose={() => {
            if (discovery) return returnToDiscovery()
            setEdit(undefined)
            if (cap && visit()?.previous?.startsWith('#capabilities')) return history.back()
            dismissDetail()
          }}
        />
      )}
    </div>
  )
}

// Compare only the proposed or edited phrases, not unrelated pairs in an existing rule.
function DiscoveryOverlaps({
  rule,
  rules,
  keywords,
  proposed,
}: {
  rule: IntentRule
  rules: IntentRule[]
  keywords: string[]
  proposed: string[]
}) {
  const tr = useT()
  const normalize = (word: string) => word.trim().toLowerCase()
  const prior = new Set(rule.keywords.map(normalize))
  const suggestions = new Set(proposed.map(normalize))
  const phrases = keywords
    .filter((word) => !prior.has(normalize(word)) || suggestions.has(normalize(word)))
    .map((phrase) => ({ phrase, lower: normalize(phrase) }))
  if (!phrases.length) return null

  // Check the retained terms first. Show one concrete example per rule.
  const retained = keywords.filter((word) => prior.has(normalize(word)))
  const examples: { name: string; word: string; phrase: string; self: boolean }[] = []
  for (const candidate of [rule, ...rules.filter((r) => r.enabled && r.id !== rule.id)]) {
    const self = candidate.id === rule.id
    for (const word of self ? retained : candidate.keywords) {
      const term = normalize(word)
      if ([...term].length < 2) continue
      const match = phrases.find(({ lower }) => lower.length > term.length && matchesTerm(lower, term))
      if (!match) continue
      examples.push({ name: candidate.name, word, phrase: match.phrase, self })
      break
    }
    if (examples.length === 4) break
  }
  if (!examples.length) return null
  return (
    <section className="st-note st-overlap" role="status">
      <h4>{tr('请核对宽泛关键词')}</h4>
      {examples.slice(0, 3).map(({ self, ...values }, index) => (
        <p key={index}>
          {tr(
            self
              ? '本意图的「{word}」已覆盖「{phrase}」。补充表达不会缩小匹配范围。'
              : '已启用意图「{name}」的「{word}」也能匹配「{phrase}」。',
          ).replace(/\{(name|word|phrase)\}/g, (_, key: keyof typeof values) => values[key])}
        </p>
      ))}
      {examples.length > 3 && <p>{tr('仅列出前 3 个重叠意图。')}</p>}
      {examples.some((e) => !e.self) && <p>{tr('启用前请核对各意图的关键词和优先级。')}</p>}
    </section>
  )
}

function RuleEditor({
  rule,
  go,
  state,
  onClose,
  example,
  discovery,
}: Pick<StudioProps, 'state' | 'go'> & {
  rule: IntentRule
  onClose: () => void
  example?: string
  discovery?: DiscoveryDraft
}) {
  const tr = useT()

  const [draft, set] = useState(rule)
  const initial = discovery ? mergeExpressions([...rule.keywords, ...discovery.keywords]) : rule.keywords
  const [words, setWords] = useState(() => initial.join('，'))
  const { busy, alert, run, isCurrent } = useMutation()
  const live = state.rules.find((r) => r.id === rule.id)
  // SSE can remove the row before the DELETE receipt arrives. Keep
  // this visit in edit mode and the requesting button mounted until
  // its receipt returns, without allowing the old form to recreate it.
  const [exists] = useState(!!live)
  const removed = !discovery && exists && !live
  const updating = discovery ? !!rule.type : exists
  const stale = !!discovery && updating && JSON.stringify(live) !== JSON.stringify(rule)
  const outdated =
    !!discovery && (!discovery.source || (state.intentDiscovery?.revision ?? 0) > discovery.source.revision)
  const entered = words
    .split(/[,，、;；\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
  const keywords = discovery
    ? words === initial.join('，')
      ? initial
      : mergeExpressions(entered)
    : [...new Set(entered)]
  const tooMany = keywords.length > 100 || keywords.some((k) => k.length > 100)
  // A group with no suggested action must not count the target rule's existing words as an addition.
  const needsExpression =
    discovery?.keywords.length === 0 && mergeExpressions([...initial, ...keywords]).length === initial.length
  const conflicts = state.rules.filter(
    (r) => r.enabled && r.id !== draft.id && r.keywords.some((k) => keywords.includes(k)),
  )
  const update = (v: Partial<IntentRule>) => set({ ...draft, ...v })
  return (
    <Modal title={updating ? tr('编辑意图') : tr('新建意图')} width={560} onClose={onClose}>
      <form
        className="st st-form"
        aria-busy={busy}
        inert={busy}
        onKeyDown={(e) => {
          if (
            discovery &&
            e.key === 'Enter' &&
            e.target instanceof HTMLInputElement &&
            !e.nativeEvent.isComposing
          )
            e.preventDefault()
        }}
        onSubmit={(e) => {
          e.preventDefault()
          if (removed || stale || outdated || tooMany || needsExpression) return
          run(async () => {
            if (!keywords.length) throw Error('请添加至少一个关键词')
            if (state.rules.some((r) => r.id !== draft.id && r.type === draft.type.trim()))
              throw Error('意图标识已存在')
            const saved = await api<{ id: string }>('/rules', {
              ...draft,
              type: draft.type.trim(),
              name: draft.name.trim(),
              keywords,
              ...(discovery && { discovery: discovery.source }),
            })
            if (!isCurrent()) return
            // Preselect only. The user must still explicitly confirm the review.
            if (!updating && discovery?.origin && saved?.id) {
              const { key, evidence, suggestion } = discovery.origin
              const groupId = discovery.source.id
              updateVisitState<DiscoveryChoices>(key, 'discovery.choices', (choices) => ({
                ...choices,
                [groupId]: { ruleId: saved.id, evidence, suggestion },
              }))
              updateVisitState(key, 'discovery.selection', () => groupId)
            }
            toast('已保存意图规则')
            onClose()
          })
        }}
      >
        {discovery && (
          <section className="st-note st-discovery-source">
            <h4>
              <Fingerprint size={15} />
              {tr('来自意图发现')}
            </h4>
            {discovery.example && <blockquote>{discovery.example.slice(0, 300)}</blockquote>}
            <p>
              {tr(
                !discovery.keywords.length
                  ? '未提取到明确动作。请根据原话手动填写含具体动作的关键词，避免写入个人信息。'
                  : rule.type
                    ? '已合并建议表达并去重，请核对关键词和客户隐私。'
                    : '请填写意图标识，核对关键词并移除个人信息。',
              )}
            </p>
            <strong>{tr(draft.enabled ? '保存后立即生效。' : '当前未启用，保存后不会参与匹配。')}</strong>
          </section>
        )}
        {example && (
          <section className="st-note" style={{ overflowWrap: 'anywhere' }}>
            <h4>{tr('未承接原话')}</h4>
            {example.slice(0, 300)}
            <p>{tr('请提取可重复使用的关键词，避免写入客户个人信息。')}</p>
          </section>
        )}
        <div className="st-pair">
          <label className="field">
            {tr('意图名称')}
            <input
              data-initial-focus
              required
              maxLength={100}
              value={draft.name}
              onChange={(e) => update({ name: e.target.value })}
              placeholder={tr('例如 查询库存')}
            />
          </label>
          <label className="field">
            {tr('意图标识')}
            <input
              required
              className="mono"
              maxLength={128}
              pattern="[A-Za-z0-9_.:\-]+"
              title={tr('仅支持英文字母、数字、点号、下划线、冒号和短横线')}
              value={draft.type}
              onChange={(e) => update({ type: e.target.value })}
              placeholder="inventory.query"
            />
          </label>
        </div>
        {exists && !discovery && (
          <button
            type="button"
            className="dl-link"
            onClick={() => {
              go('quality', undefined, 'metrics')
              seedVisitState('case.scope', { kind: 'intent', key: rule.id })
            }}
          >
            <History size={14} />
            {tr('历史轮次')}
          </button>
        )}
        <label className="field">
          {tr('关键词')}
          <textarea
            aria-label={tr('关键词')}
            rows={3}
            placeholder={tr('例如 库存，还有货吗，剩几件')}
            value={words}
            onChange={(e) => setWords(e.target.value)}
            required
          />
          <small className="st-muted">
            {tr('用逗号或换行分隔，共')} {keywords.length} {tr('个关键词。')}
          </small>
        </label>
        {tooMany && (
          <p className="st-warning" role="alert">
            {tr('最多 100 个关键词，每个不超过 100 个字符。')}
          </p>
        )}
        {conflicts.length > 0 && (
          <div className="st-warning">
            {tr('与')}
            {conflicts.map((r) => '「' + r.name + '」').join('、')}
            {tr('存在相同关键词，请核对优先级。')}
          </div>
        )}
        {discovery && !tooMany && (
          <DiscoveryOverlaps
            rule={rule}
            rules={state.rules}
            keywords={keywords}
            proposed={discovery.keywords}
          />
        )}
        <label className="field">
          {tr('映射能力')}
          <select value={draft.capabilityId} onChange={(e) => update({ capabilityId: e.target.value })}>
            <option value="">{tr('暂不映射')}</option>
            {state.capabilities.map((c) => (
              <option value={c.id} key={c.id}>
                {c.name} · {tr(riskLabels[c.risk])}
                {c.enabled ? '' : tr('（已停用）')}
              </option>
            ))}
          </select>
        </label>
        <div className="st-pair">
          <label className="field">
            {tr('风险等级')}
            <select
              value={draft.risk}
              onChange={(e) => update({ risk: e.target.value as IntentRule['risk'] })}
            >
              {Object.entries(riskLabels).map(([key, label]) => (
                <option value={key} key={key}>
                  {tr(label)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {tr('优先级（0 至 1000）')}
            <input
              type="number"
              required
              min="0"
              max="1000"
              step={1}
              value={Number.isFinite(draft.priority) ? draft.priority : ''}
              onChange={(e) => update({ priority: e.target.valueAsNumber })}
            />
          </label>
        </div>
        <div className="field">
          <label className="field">
            {tr('父意图')}
            <ParentSelect
              rule={draft}
              rules={state.rules}
              disabled={busy}
              change={(parentId) => update({ parentId })}
            />
          </label>
          <ParentHelp />
        </div>
        <Toggle checked={draft.enabled} onChange={(enabled) => update({ enabled })}>
          {tr('启用意图')}
        </Toggle>
        {outdated ? (
          <p className="st-error" role="alert">
            {tr('分组依据已变化，请重新扫描后核对')}
          </p>
        ) : (
          stale && (
            <p className="st-warning" role="alert">
              {tr('目标意图已变更或移除，请返回意图发现重新选择。')}
            </p>
          )
        )}
        {alert}
        <footer className="st-submit">
          {removed && <span role="status">{tr('意图已移除')}</span>}
          {exists && !discovery && (
            <Remove
              name={rule.name}
              path={'/rules/' + encodeURIComponent(rule.id)}
              onClose={onClose}
              disabled={removed}
            />
          )}
          <button className="btn" type="button" onClick={onClose}>
            {tr('取消')}
          </button>
          <button
            className="btn primary"
            disabled={busy || removed || stale || outdated || tooMany || needsExpression}
          >
            <Check size={16} />
            {tr('保存意图')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

function PolicyRow({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <div className="st-policy-row">
      <div>
        <b>{title}</b>
        <p className="st-muted">{hint}</p>
      </div>
      {children}
    </div>
  )
}

function Policies({ state, go }: StudioProps) {
  const gated = !!state.release?.config.enabled
  const tr = useT()

  const [draft, setDraft] = useVisitState<Policy | undefined>('policy', undefined)
  const [base, setBase] = useVisitState<Policy | undefined>('policy.previous', undefined)
  const { run, busy, alert, setError } = useMutation()
  const values = draft || state.policy
  const update = (data: Partial<Policy>) => {
    if (!base) setBase(state.policy)
    setDraft({ ...values, ...data })
  }
  function reset() {
    setDraft(undefined)
    setBase(undefined)
    setError('')
  }
  const dirty = JSON.stringify(values) !== JSON.stringify(state.policy)
  return (
    <form
      className="page st"
      onSubmit={(e) => {
        e.preventDefault()
        run(async () => {
          if (gated) {
            go('quality', undefined, 'policy')
            seedVisitState('quality.candidate', values)
            return
          }
          await api('/policy', { ...values, previous: base ?? state.policy })
          toast('策略已生效')
          reset()
        })
      }}
    >
      <header className="page-head">
        <div>
          <h1>{tr('运行策略')}</h1>
          <p>
            {tr(
              gated
                ? '上线门禁已启用。将修改带入对比评测，通过门禁后再上线。'
                : '调整意图判定、交互和任务执行规则。发布后即时生效。',
            )}
          </p>
        </div>
        <div className="st-actions">
          <button
            type="button"
            className="btn"
            onClick={() => {
              go('quality', undefined, 'metrics')
              seedVisitState('case.scope', { kind: 'policy', key: '' })
            }}
          >
            <History size={15} />
            {tr('策略案例')}
          </button>
          <button type="button" className="btn" disabled={(!dirty && !draft) || busy} onClick={reset}>
            <Undo2 size={15} />
            {tr('重置')}
          </button>
          <button
            type="button"
            className={gated ? 'btn primary' : 'btn'}
            disabled={busy}
            onClick={(event) => {
              if (!event.currentTarget.form?.reportValidity()) return
              go('quality', undefined, 'policy')
              seedVisitState('quality.candidate', values)
            }}
          >
            <FlaskConical size={16} />
            {tr('对比评测')}
          </button>
          <button type="button" className="btn" onClick={() => go('policies', undefined, 'release')}>
            <ShieldCheck size={16} />
            {tr('策略上线')}
          </button>
          {!gated && (
            <button className="btn primary" disabled={!dirty || busy}>
              <CloudUpload size={16} />
              {tr('发布策略')}
            </button>
          )}
        </div>
      </header>
      {alert}
      <div className="st-split">
        <div className="st-stack">
          <section className="panel st-policy">
            <h3>
              <Fingerprint size={18} />
              {tr('交互与意图')}
            </h3>
            <PolicyRow title={tr('最低置信度')} hint={tr('低于阈值的已识别意图将被拦截。')}>
              <div className="st-meter">
                <input
                  aria-label={tr('最低置信度')}
                  type="range"
                  min="0"
                  max="1"
                  step=".01"
                  value={values.minConfidence}
                  onChange={(e) => update({ minConfidence: +e.target.value })}
                />
                <strong>{Math.round(values.minConfidence * 100)}%</strong>
              </div>
            </PolicyRow>
            <PolicyRow title={tr('预测性准备')} hint={tr('在收到部分输入时，提前准备可用的只读结果。')}>
              <Toggle checked={values.allowPredict} onChange={(allowPredict) => update({ allowPredict })}>
                {tr('允许预测')}
              </Toggle>
            </PolicyRow>
            <PolicyRow title={tr('用户打断')} hint={tr('允许新一轮输入打断当前生成。已提交任务独立运行。')}>
              <div className="st-actions">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => go('voice', undefined, 'interruptions')}
                >
                  {tr('配置打断策略')}
                  <ArrowUpRight size={13} />
                </button>
                <Toggle
                  checked={values.allowInterrupt}
                  onChange={(allowInterrupt) => update({ allowInterrupt })}
                >
                  {tr('允许打断')}
                </Toggle>
              </div>
            </PolicyRow>
          </section>
          <section className="panel st-policy">
            <h3>
              <ShieldCheck size={18} />
              {tr('执行与审批')}
            </h3>
            <PolicyRow title={tr('人工审批')} hint={tr('流程中的审批节点可进一步提高要求。')}>
              <select
                aria-label={tr('审批方式')}
                value={values.approval}
                onChange={(e) => update({ approval: e.target.value as Policy['approval'] })}
              >
                <option value="write">{tr('写入与风险操作')}</option>
                <option value="all">{tr('全部操作')}</option>
              </select>
            </PolicyRow>
            <PolicyRow title={tr('执行超时')} hint={tr('单次任务的最长等待时间。')}>
              <label>
                <input
                  aria-label={tr('执行超时')}
                  required
                  type="number"
                  min="100"
                  max="120000"
                  value={values.timeoutMs}
                  onChange={(e) => update({ timeoutMs: +e.target.value })}
                />
                {tr('毫秒')}
              </label>
            </PolicyRow>
            <PolicyRow title={tr('失败重试')} hint={tr('仅对可重试的幂等操作生效。')}>
              <label>
                <input
                  aria-label={tr('失败重试')}
                  required
                  type="number"
                  min="0"
                  max="5"
                  value={values.retries}
                  onChange={(e) => update({ retries: +e.target.value })}
                />
                {tr('次')}
              </label>
            </PolicyRow>
            <PolicyRow title={tr('并发上限')} hint={tr('同时运行的任务数量。')}>
              <label>
                <input
                  aria-label={tr('并发上限')}
                  required
                  type="number"
                  min="1"
                  max="100"
                  value={values.maxConcurrent}
                  onChange={(e) => update({ maxConcurrent: +e.target.value })}
                />
                {tr('个')}
              </label>
            </PolicyRow>
          </section>
        </div>
        <aside className="panel st-aside st-stack">
          <h3>
            <Network size={17} />
            {tr('生效范围')}
          </h3>
          <select
            aria-label={tr('生效范围')}
            value={values.agentId || ''}
            onChange={(e) => update({ agentId: e.target.value || undefined })}
          >
            <option value="">{tr('全部智能体')}</option>
            {state.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <p className="st-muted">
            {values.agentId
              ? tr('该策略仅应用于选中的智能体。其他智能体使用平台默认策略。')
              : tr('此策略将作用于工作区内所有智能体。')}
          </p>
          <section className="st-note">
            <h4>
              <LockKeyhole size={15} />
              {tr('平台约束')}
            </h4>
            <p>{tr('外部写入、MCP 工具和中高风险操作必须经过人工审批。未获授权的能力不可调用。')}</p>
          </section>
          <button
            className="btn"
            type="button"
            onClick={() => {
              go('deployment')
            }}
          >
            <History size={16} />
            {tr('版本与回滚')}
          </button>
        </aside>
      </div>
    </form>
  )
}

function Deployment({ state, go, id }: StudioProps) {
  const tr = useT()

  const expectedVersion = state.workspaceHistory?.[0]?.seq ?? 0
  const [note, setNote] = useVisitState('deployment.note', '')
  const [selected, setSelected] = useVisitState('deployment.version', id || '')
  const [includeCases, include] = useVisitState('deployment.checkBadCases', false)
  const [issue, setIssue] = useState('')
  const { run, busy, alert, setError, isCurrent } = useMutation()
  const [restoring, setRestoring] = useState(false)
  const versions = state.versions.slice().sort((a, b) => b.createdAt - a.createdAt)
  const current = selected ? versions.find((v) => v.id === selected) : versions[0]
  const gated = !!state.release?.config.enabled
  const extra = additionalBadCases(state)
  async function writeVersion<T>(path: string, data: object) {
    setIssue('')
    try {
      return await api<T>(path, { ...data, evaluationVersion: state.evaluationVersion })
    } catch (err) {
      if (isCurrent() && err instanceof ApiError && err.badCaseId) setIssue(err.badCaseId)
      throw err
    }
  }
  const failure = alert && (
    <>
      {alert}
      {issue && (
        <button className="btn sm" onClick={() => go('quality', issue, 'cases')}>
          {tr('查看失败的 Badcase')} <ArrowUpRight size={14} />
        </button>
      )}
    </>
  )
  const live = state.release?.requests
    .filter((r) => r.publishedAt)
    .sort((a, b) => b.publishedAt! - a.publishedAt!)[0]
  const interruptionReport =
    !gated && current?.interruption
      ? compareInterruptions(
          state.interruption,
          restoreInterruption(state.interruption, current.interruption),
        )
      : undefined
  const blocked = !!state.release?.config.protectInterruptions && !!interruptionReport?.regressions.length
  const canRestore =
    !gated ||
    !!(
      live &&
      live.status !== 'rolledBack' &&
      live.backupId === current?.id &&
      (live.publishedRevision ?? 0) === (state.policyRevision ?? 0)
    )
  const sections = [
    ['agents', '智能体', 'agents'],
    ['flows', '流程', 'flow'],
    ['rules', '意图规则', 'intents'],
  ] as const
  const compare = (key: 'agents' | 'flows' | 'rules') => {
    if (!current) return []
    const names = new Map([...current[key], ...state[key]].map((v) => [v.id, v.name]))
    return [...names].flatMap(([id, name]) => {
      const snapshot = current[key].find((v) => v.id === id)
      const live = state[key].find((v) => v.id === id)
      if (JSON.stringify(snapshot) === JSON.stringify(live)) return []
      return [(!snapshot ? '移除 ' : !live ? '恢复 ' : '修改 ') + name]
    })
  }
  return (
    <section className="page st">
      <header className="page-head">
        <div>
          <h1>
            {tr('快照与回滚')} {expectedVersion > 0 && <span className="tag">#{expectedVersion}</span>}
          </h1>
          <p>{tr('保存当前运行配置，检查变更并回滚至指定版本。')}</p>
        </div>
        <div className="st-actions">
          <button className="btn" onClick={() => go('deployment', undefined, 'history')}>
            <History size={15} />
            {tr('发布版本管理')}
          </button>
          <button className="btn" onClick={() => go('policies', undefined, 'release')}>
            <ShieldCheck size={15} />
            {tr('策略上线')}
          </button>
          <button className="btn" onClick={() => go('evaluations')}>
            <FlaskConical size={15} />
            {tr('回归评估')}
          </button>
        </div>
      </header>
      <div className="st-split">
        <main className="st-stack">
          <section className="panel st-policy">
            <h3>
              <CircleDot size={16} />
              {tr('当前工作区')} <span className="tag green">{tr('生效中')}</span>
            </h3>
            <div className="st-current">
              {sections.map(([key, label, page]) => (
                <button key={key} onClick={() => go(page)}>
                  <span>
                    {tr(label)}
                    <ArrowUpRight size={14} />
                  </span>
                  <strong>{state[key].length}</strong>
                </button>
              ))}
              <button onClick={() => go('policies')}>
                <span>
                  {tr('意图阈值')}
                  <ArrowUpRight size={14} />
                </span>
                <strong>{Math.round(100 * state.policy.minConfidence)}%</strong>
              </button>
            </div>
            <p className="st-muted" style={{ marginBottom: 10 }}>
              {tr('保存快照前，所有选中的用例必须通过。')} {tr('正式用例')} {state.evaluations.length}
            </p>
            {extra.length > 0 && (
              <label className="row" style={{ marginBottom: 12 }}>
                <input
                  type="checkbox"
                  disabled={gated || busy}
                  checked={gated || includeCases}
                  onChange={(e) => include(e.target.checked)}
                />
                {tr('同时检查已标注且未转正式的 Badcase')} · {extra.length}
                {gated && <span className="tag">{tr('门禁要求')}</span>}
              </label>
            )}
            <form
              className="st-actions"
              onSubmit={(e) => {
                e.preventDefault()
                if (busy) return
                setRestoring(false)
                run(async () => {
                  const saved = await writeVersion<Version>('/versions', {
                    note: note.trim(),
                    expectedVersion,
                    checkBadCases: gated || includeCases,
                  })
                  if (!isCurrent()) return
                  setSelected(saved.id)
                  setNote('')
                  toast('已保存当前版本')
                })
              }}
            >
              <input
                value={note}
                aria-label={tr('版本说明')}
                disabled={busy}
                required
                maxLength={200}
                onChange={(e) => setNote(e.target.value)}
                placeholder={tr('简述本次变更')}
              />
              <button className="btn primary" disabled={busy || !note.trim()}>
                <Save size={15} />
                {tr('保存快照')}
              </button>
            </form>
            {!restoring && failure}
          </section>
          <section className="panel st-policy">
            <h3>
              <History size={17} />
              {tr('版本历史')}
            </h3>
            {versions.map((v) => (
              <button
                key={v.id}
                className="st-ver"
                disabled={busy}
                aria-pressed={v.id === current?.id}
                onClick={() => {
                  if (restoring) setError('')
                  setSelected(v.id)
                }}
              >
                <FileClock size={18} />
                <span>
                  <b>{tr(v.note)}</b>
                  <small>
                    {new Date(v.createdAt).toLocaleString('zh-CN', { hour12: false })} · {v.agents.length}{' '}
                    {tr('个智能体 ·')} {v.rules.length} {tr('条规则')}
                  </small>
                </span>
                <ChevronRight size={15} />
              </button>
            ))}
            {!versions.length && <p className="st-empty">{tr('尚无配置快照')}</p>}
          </section>
        </main>
        <aside className="st-aside panel st-stack">
          <h3>
            <History size={17} />
            {tr('回滚预览')}
          </h3>
          {current && (
            <>
              <strong>{tr(current.note)}</strong>
              {!gated &&
                sections.map(([key, label]) => {
                  const diff = compare(key)
                  return (
                    <div key={key}>
                      <div className="st-line">
                        {tr(label)}
                        <small className="st-muted">
                          {diff.length} {tr('项变更')}
                        </small>
                      </div>
                      {diff.map((item, i) => (
                        <p key={i} className="st-muted">
                          {item}
                        </p>
                      ))}
                    </div>
                  )
                })}
              <div className="st-line">
                {tr('运行策略')}
                <small className="st-muted">
                  {JSON.stringify(current.policy) === JSON.stringify(state.policy)
                    ? tr('无变更')
                    : tr('将更新')}
                </small>
              </div>
              {!gated && (
                <div className="st-line">
                  {tr('打断控制')}
                  <small className="st-muted">
                    {current.interruption &&
                    JSON.stringify(current.interruption) !== JSON.stringify(state.interruption)
                      ? tr('将更新')
                      : tr('无变更')}
                  </small>
                </div>
              )}
              {interruptionReport && (
                <div className="st-muted">
                  {tr('打断验证 · 线上 → 快照')} · {interruptionReport.suite}
                  <div>
                    {interruptionReport.baseline} / {interruptionReport.rows.length} →{' '}
                    {interruptionReport.passed} / {interruptionReport.rows.length}
                  </div>
                  {!!interruptionReport.regressions.length && (
                    <p role="status" style={{ color: blocked ? 'var(--red)' : 'var(--orange)' }}>
                      {interruptionReport.regressions.map((name) => tr(name)).join(' · ')} ·{' '}
                      {tr(blocked ? '打断保护已阻止回滚' : '新增退步')}
                    </p>
                  )}
                </div>
              )}
              <p className="st-muted">
                {tr(
                  gated
                    ? canRestore
                      ? '将仅恢复本次发布前的运行策略，保留其他配置。'
                      : '仅可回滚当前发布的原始备份'
                    : '快照不包含会话、业务数据、能力和模型凭证。回滚前将自动保存当前配置。',
                )}
                {tr('回滚前复测正式用例和已标注的 Badcase，只拦截新增失败。')}
              </p>
              {restoring && failure}
              <button
                className="btn"
                disabled={busy || !canRestore || blocked}
                onClick={() => {
                  if (
                    !confirm(
                      gated
                        ? tr('确认恢复本次上线前的策略？')
                        : tr('确认回滚到「') +
                            tr(current.note) +
                            tr('」吗？智能体、流程、意图、策略和打断控制将立即更新。'),
                    )
                  )
                    return
                  setSelected(current.id)
                  setRestoring(true)
                  run(async () => {
                    await writeVersion<{ ok: true }>(
                      '/versions/' + encodeURIComponent(current.id) + '/rollback',
                      {
                        expectedVersion,
                        expectedScope: gated ? 'policy' : 'workspace',
                      },
                    )
                    if (!isCurrent()) return
                    toast('已回滚到「' + current.note + '」')
                  })
                }}
              >
                <Undo2 size={15} />
                {tr('回滚到此版本')}
              </button>
            </>
          )}
          {!current && (
            <p className="st-muted">
              {tr(
                selected
                  ? '指定版本不存在，请从历史记录中重新选择。'
                  : '保存快照后，在此检查回滚将带来的变更。',
              )}
            </p>
          )}
        </aside>
      </div>
    </section>
  )
}
