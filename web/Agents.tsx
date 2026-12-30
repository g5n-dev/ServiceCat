import { ButtonGroup } from './ButtonGroup'
import { useT } from './i18n'
import { openPlanner, useVisitState, visit } from './navigation'
import { useState } from 'react'
import { flushSync } from 'react-dom'
import {
  Activity,
  ArrowUpRight,
  BookOpen,
  Bot,
  BrainCircuit,
  Braces,
  Copy,
  FlaskConical,
  GitBranch,
  KeyRound,
  Plus,
  Save,
  Target,
  PackageSearch,
  Headset,
  LayoutTemplate,
  MessageCircleQuestion,
  Waypoints,
} from 'lucide-react'
import type { Agent } from '../shared.ts'
import { api, Modal, toast } from './ui'
import {
  Remove,
  Risk,
  SearchField,
  Toggle,
  uid,
  useMutation,
  type StudioProps,
  dismissStudioDetail,
} from './StudioControls'
import { ClarificationControl, clarificationIssue, savedClarification } from './ClarificationControl'
import { TopicControl, topicError, savedTopic } from './TopicControl'
import { modelRouteIssue } from '../modelRouteRules'
import { orchestrationIssue } from '../voiceOrchestration'
import { AgentModels } from './AgentModels'
import { AgentAssistance } from './AgentAssistance'
import './studio.css'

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
export default function Agents(props: StudioProps) {
  const { state, go, id, sub, onSub } = props
  const tr = useT()
  const admin = props.user?.role === 'admin'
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
        <ButtonGroup variant="segment" className="st-tabs">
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
        </ButtonGroup>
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
                  <span>
                    {a.modelRoute && tr('并行') + ' × ' + (a.modelRoute.alternatives.length + 1) + ' · '}
                    {model?.name || (a.modelId ? tr('模型不可用') : tr('本地规则'))}
                  </span>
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
              <button className="st-agent-voice" onClick={() => go('agents', a.id, 'orchestration')}>
                <Waypoints size={15} />
                {tr('语音编排')}
                <span>{tr(a.voiceOrchestration ? '双路协作' : '常规路径')}</span>
                <ArrowUpRight size={14} />
              </button>
              <button className="st-agent-voice" onClick={() => openPlanner(state, a.id)}>
                <BrainCircuit size={15} />
                {tr('规划 Agent')}
                <span>
                  {state.planners?.find((p) => p.agentId === a.id && p.channel !== 'manual')?.name ??
                    tr('配置编排')}
                </span>
                <ArrowUpRight size={14} />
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
                      setEdit({
                        ...a,
                        id: uid('agent'),
                        name: a.name + ' 副本',
                        enabled: false,
                        modelRoute: undefined,
                        voiceOrchestration: undefined,
                        assistance: undefined,
                        clarification: admin ? a.clarification : undefined,
                      })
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
          admin={admin}
          previous={pending ? pending.previous : edit}
          focusCapability={fromConnector}
          state={state}
          go={go}
          retain={retain}
          onClose={() => {
            setEdit(undefined)
            if (fromConnector && visit()?.previous?.startsWith('#capabilities')) return history.back()
            dismissStudioDetail(props)
          }}
        />
      )}
    </div>
  )
}

function AgentEditor({
  agent,
  admin,
  previous,
  focusCapability,
  retain,
  state,
  onClose,
  go,
}: Pick<StudioProps, 'state' | 'go'> & {
  agent: Agent
  admin: boolean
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
  const removed = !!base && !state.agents.some((a) => a.id === agent.id)
  const update = (data: Partial<Agent>) => set({ ...draft, ...data })
  const chats = state.models.filter((m) => m.kind === 'chat')
  const chatIds = new Set(chats.map((m) => m.id))
  const invalidRoute = modelRouteIssue(draft, chatIds) ?? orchestrationIssue(draft, chatIds)
  const protectedReads = !!base?.assistance && !admin
  const locked = protectedReads || (!!(base?.modelRoute || base?.voiceOrchestration) && !admin)
  const selectedFlow = state.flows.find((f) => f.id === draft.flowId)
  const invalidClarification = admin && clarificationIssue(draft.clarification)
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
          if (!draft.name.trim() || invalidRoute) {
            setTab('base')
            return
          }
          if (invalidTopic) {
            setTab('topic')
            return
          }
          if (invalidClarification) {
            setTab('clarification')
            return
          }
          run(async () => {
            await api('/agents', {
              ...draft,
              name: draft.name.trim(),
              modelRoute: draft.modelRoute ?? (base?.modelRoute ? null : undefined),
              topic: savedTopic(draft.topic),
              clarification: savedClarification(draft.clarification),
              previous: base,
            })
            if (!isCurrent()) return
            toast('已保存智能体')
            onClose()
          })
        }}
      >
        <ButtonGroup
          variant="segment"
          className={'st-tabs st-agent-tabs' + (admin ? ' has-clarification' : '')}
        >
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
          {admin && (
            <button
              type="button"
              aria-pressed={tab === 'clarification'}
              onClick={() => setTab('clarification')}
            >
              <MessageCircleQuestion size={15} />
              {tr('消歧话术')}
            </button>
          )}
        </ButtonGroup>
        {admin && tab === 'clarification' && (
          <ClarificationControl
            value={draft.clarification}
            onChange={(clarification) => update({ clarification })}
          />
        )}
        {tab === 'topic' && (
          <TopicControl
            topic={draft.topic}
            rules={state.rules}
            lockEnabled={protectedReads}
            update={(topic) => update({ topic })}
          />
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
            <AgentModels agent={draft} chats={chats} update={update} admin={admin} />
            <label className="field">
              {tr('编排流程')}
              <select
                disabled={protectedReads}
                value={draft.flowId || ''}
                onChange={(e) => update({ flowId: e.target.value })}
              >
                <option value="">{tr('意图自动路由')}</option>
                {state.flows.map((f) => (
                  <option value={f.id} key={f.id}>
                    {f.name}
                    {f.enabled ? '' : tr('（已停用）')}
                  </option>
                ))}
              </select>
            </label>
            {(!chats.length || (admin && chats.length < 2)) && (
              <span className="st-muted">
                {chats.length ? tr('并行调用需要至少两个对话模型。') : tr('可在模型接入页添加对话模型。')}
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
            {(admin || draft.assistance) && (
              <AgentAssistance
                agent={draft}
                admin={admin}
                hasModel={chats.some((m) => (draft.modelId ? m.id === draft.modelId : m.active))}
                onChange={(assistance) => update({ assistance })}
              />
            )}
            <Toggle disabled={locked} checked={draft.enabled} onChange={(enabled) => update({ enabled })}>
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
            {protectedReads && <p className="st-muted">{tr('仅管理员可更改智能体辅助策略及其授权。')}</p>}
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
                        disabled={protectedReads}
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
        {invalidRoute && (
          <div className="st-error" role="alert">
            {tr(invalidRoute)}
            {tab !== 'base' && (
              <button type="button" className="st-link" onClick={() => setTab('base')}>
                {tr('多模型路由')}
              </button>
            )}
          </div>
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
        {invalidClarification && (
          <div className="st-error" role="alert">
            {tr(invalidClarification)}
            {tab !== 'clarification' && (
              <button type="button" className="st-link" onClick={() => setTab('clarification')}>
                {tr('消歧话术')}
              </button>
            )}
          </div>
        )}
        {alert}
        <footer className="st-submit">
          {removed && <span role="status">{tr('智能体已移除')}</span>}
          {base && !locked && (admin || !base?.clarification) && (
            <Remove
              disabled={removed}
              path={'/agents/' + encodeURIComponent(agent.id)}
              name={agent.name}
              onClose={onClose}
            />
          )}
          <button type="button" className="btn" onClick={onClose}>
            {tr('取消')}
          </button>
          <button
            className="btn primary"
            disabled={
              busy ||
              removed ||
              !draft.name.trim() ||
              !!invalidTopic ||
              !!invalidRoute ||
              !!invalidClarification
            }
          >
            <Save size={15} />
            {tr('保存智能体')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
