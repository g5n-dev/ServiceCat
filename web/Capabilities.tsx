import { ButtonGroup } from './ButtonGroup'
import { seedVisitState, useVisitState } from './navigation'
import { useT } from './i18n'
import { useRef, useState } from 'react'
import {
  ArrowUpRight,
  Bot,
  Braces,
  ChevronRight,
  CirclePlus,
  CloudDownload,
  CodeXml,
  Cpu,
  Database,
  FileJson,
  FlaskConical,
  Import,
  KeyRound,
  Network,
  Plug,
  Save,
  Server,
  Upload,
  X,
} from 'lucide-react'
import type { Capability, Connection } from '../shared.ts'
import { api, Modal, toast } from './ui'
import {
  Remove,
  Risk,
  SearchField,
  Toggle,
  riskLabels,
  uid,
  useMutation,
  type StudioProps,
  dismissStudioDetail,
} from './StudioControls'
import { importOperations, type ImportedOperation } from './openapi'
import { emptySandbox } from './Sandbox'
import { ConnectorTest } from './ConnectorTest'
import { ConnectionForm, Connections } from './Connections'
import { EntrySettings } from './EntrySettings'
import { lookupQuery, sqlExample } from '../sqlLookup.ts'
import { SqlFields } from './SqlFields'
import './connector.css'

import './studio.css'
const kinds = {
  builtin: { icon: Braces, title: '内置' },
  http: { icon: CodeXml, title: 'HTTP' },
  sql: { icon: Database, title: 'SQL' },
  mcp: { icon: Plug, title: 'MCP' },
  a2a: { icon: Bot, title: 'A2A' },
}
type Protocol = Exclude<Capability['kind'], 'builtin'>
const methods = [
  { kind: 'http', title: 'HTTP 接入', hint: '业务接口与 Webhook', Icon: CodeXml },
  { kind: 'sql', title: 'SQL 接入', hint: '只读查询与命名参数', Icon: Database },
  { kind: 'mcp', title: 'MCP 接入', hint: '发现并注册工具', Icon: Plug },
  { kind: 'a2a', title: 'A2A 接入', hint: '通过 Agent Card 发现智能体', Icon: Bot },
  { kind: 'models', title: 'OpenAI 兼容', hint: '连接模型服务', Icon: Cpu },
] as const
const defaultMessage = '{"text":"{{text}}"}'
const blank = (kind: Protocol = 'http'): Capability => ({
  id: uid(kind === 'http' ? 'api' : kind),
  name: '',
  description: '',
  kind,
  method: kind === 'http' ? 'GET' : undefined,
  a2aVersion: kind === 'a2a' ? '1.0' : undefined,
  url: '',
  enabled: true,
  risk: kind === 'http' || kind === 'sql' ? 'low' : 'medium',
  query: kind === 'sql' ? sqlExample : undefined,
  timeoutMs: 10000,
  body: kind === 'a2a' ? defaultMessage : kind === 'sql' ? '' : '{}',
  schema: '',
  idempotent: false,
})

export function Capabilities(props: StudioProps) {
  const { state, go, id, sub, onSub, user } = props
  const tr = useT()

  const admin = user?.role === 'admin'
  const [q, setQ] = useVisitState('capability.query', '')
  const [tab, setTab] = useState(sub && Object.hasOwn(kinds, sub) ? sub : 'all')
  const detail = state.capabilities.find((c) => c.id === id)
  const [editing, setEditing] = useState<Capability | undefined>(detail)
  const [importing, setImporting] = useState(false)
  const [serving, setServing] = useState(false)
  const [savedId, setSavedId] = useVisitState('connector.saved', '')
  const saved = state.capabilities.find((c) => c.id === savedId && c.kind !== 'builtin')
  function closeEditor() {
    setEditing(undefined)
    dismissStudioDetail(props)
  }
  const list = state.capabilities.filter(
    (c) =>
      (tab === 'all' || c.kind === tab) &&
      [c.id, c.name, c.tool, c.description].join(' ').toLowerCase().includes(q.trim().toLowerCase()),
  )
  return (
    <section className="page st connector-page">
      <header className="page-head">
        <div>
          <h1>{tr('能力中心')}</h1>
          <p>
            {admin
              ? tr('注册业务接口与工具，在智能体中分配调用权限。')
              : tr('查看已注册的接口与工具。接口地址与凭证由管理员维护。')}
          </p>
        </div>
        {admin && (
          <div className="st-actions">
            <Connections state={state} direct={sub === 'connections' && !id} />
            <button className="btn" onClick={() => setServing(true)}>
              <Server size={15} />
              {tr('对外服务')}
            </button>
            <button className="btn" onClick={() => setImporting(true)}>
              <Import size={15} />
              {tr('导入 OpenAPI')}
            </button>
            <button
              className="btn primary"
              onClick={() =>
                setEditing(blank(tab === 'sql' || tab === 'mcp' || tab === 'a2a' ? tab : 'http'))
              }
            >
              <CirclePlus size={16} />
              {tr('注册能力')}
            </button>
          </div>
        )}
      </header>
      {admin && serving && <EntrySettings agents={state.agents} onClose={() => setServing(false)} />}
      {admin && (
        <nav className="connector-shortcuts" aria-label={tr('快速接入')}>
          {methods.map(({ kind, title, hint, Icon }) => (
            <button
              type="button"
              key={kind}
              className="panel"
              aria-label={tr(title)}
              onClick={() =>
                kind === 'models' ? go('models', undefined, 'connect') : setEditing(blank(kind))
              }
            >
              <span className="st-icon">
                <Icon size={18} />
              </span>
              <span>
                <b>{tr(title)}</b>
                <small>{tr(hint)}</small>
              </span>
              <ArrowUpRight size={15} />
            </button>
          ))}
        </nav>
      )}
      {admin && saved && (
        <SetupGuide
          key={saved.id}
          state={state}
          go={go}
          saved={saved}
          configure={() => setEditing(saved)}
          close={() => setSavedId('')}
        />
      )}
      <div className="st-toolbar">
        <ButtonGroup variant="segment" className="st-tabs">
          {[['all', tr('全部')], ...Object.entries(kinds).map(([key, v]) => [key, v.title])].map(
            ([key, label]) => (
              <button
                key={key}
                aria-pressed={tab === key}
                onClick={() => {
                  setTab(key)
                  onSub?.(key)
                }}
              >
                {tr(label)}
                <small>{state.capabilities.filter((c) => key === 'all' || c.kind === key).length}</small>
              </button>
            ),
          )}
        </ButtonGroup>
        <SearchField value={q} onChange={setQ} placeholder={tr('搜索名称、工具或标识')} />
      </div>
      <div className="st-list panel">
        <div className="st-cap st-cap-head">
          <span>{tr('能力')}</span>
          <span>{tr('接入方式')}</span>
          <span>{tr('授权智能体')}</span>
          <span>{tr('风险等级')}</span>
          <span>{tr('状态')}</span>
          <span />
        </div>
        {list.map((c) => {
          const agents = state.agents.filter((a) => a.capabilityIds.includes(c.id))
          const { icon: Icon, title } = kinds[c.kind]
          // Only administrators receive the connector list. Other roles cannot
          // infer an outage from its absence in their projected workspace.
          const unavailable = admin && c.enabled && connectorIssue(c, state.connections)
          return (
            <button className="st-cap" key={c.id} onClick={() => setEditing(c)}>
              <span className="st-identity">
                <span className="st-icon">
                  <Icon size={18} />
                </span>
                <span>
                  <b>{c.name}</b>
                  <code>{c.id}</code>
                </span>
              </span>
              <span>
                {tr(title)} {c.kind === 'http' && c.method}
                {c.kind === 'a2a' && (c.a2aVersion || '1.0')}{' '}
                {c.connectionId && <Plug size={13} aria-label={tr('已绑定连接器')} />}
                {c.hasSecret && <KeyRound size={13} aria-label={tr('已配置凭证')} />}
              </span>
              <span title={agents.map((a) => a.name).join('、')}>
                <Network size={14} />
                {agents.length} {tr('个')}
              </span>
              <span>
                <Risk value={c.risk} />
              </span>
              <span className={unavailable ? 'st-off connector-off' : c.enabled ? 'st-on' : 'st-off'}>
                {unavailable ? tr(unavailable) : c.enabled ? tr('已启用') : tr('已停用')}
              </span>
              <ChevronRight size={15} />
            </button>
          )
        })}
        {!list.length && <div className="st-empty">{tr('没有符合条件的能力')}</div>}
      </div>
      {editing &&
        (admin ? (
          <CapabilityEditor
            original={editing}
            state={state}
            onClose={closeEditor}
            onSaved={(saved) => {
              if (!detail && tab !== 'all' && tab !== saved.kind) {
                setTab(saved.kind)
                onSub?.(saved.kind)
              }
              if (
                q &&
                ![saved.id, saved.name, saved.tool, saved.description]
                  .join(' ')
                  .toLowerCase()
                  .includes(q.trim().toLowerCase())
              )
                setQ('')
              if (saved.kind !== 'builtin') {
                setSavedId(saved.id)
                seedVisitState('connector.saved', saved.id)
              }
              closeEditor()
            }}
          />
        ) : (
          <Modal title={editing.name} onClose={closeEditor}>
            <div className="st st-stack">
              <div className="st-line">
                <code>{editing.id}</code>
                <Risk value={editing.risk} />
              </div>
              <p>{editing.description || tr('暂无业务描述')}</p>
              <div className="st-line">
                {tr('超时')}
                <span>{editing.timeoutMs} ms</span>
              </div>
              <div className="st-line">
                {tr('授权智能体')}
                <span>
                  {state.agents
                    .filter((a) => a.capabilityIds.includes(editing.id))
                    .map((a) => a.name)
                    .join('、') || tr('无')}
                </span>
              </div>
              <div className="st-line">
                {tr('关联意图')}
                <span>
                  {state.rules
                    .filter((r) => r.capabilityId === editing.id)
                    .map((r) => r.name)
                    .join('、') || tr('无')}
                </span>
              </div>
            </div>
          </Modal>
        ))}
      {importing && (
        <Importer
          onSelect={(cap) => {
            setEditing(cap)
            setImporting(false)
          }}
          onClose={() => setImporting(false)}
        />
      )}
    </section>
  )
}

function connectorIssue(cap: Capability, connections?: Connection[]) {
  if (!cap.connectionId) return
  const connector = connections?.find((c) => c.id === cap.connectionId && c.kind === cap.kind)
  if (!connector) return '连接器不可用'
  if (!connector.enabled) return '连接器已停用'
}

function SetupGuide({
  state,
  go,
  saved,
  configure,
  close,
}: Pick<StudioProps, 'state' | 'go'> & { saved: Capability; configure: () => void; close: () => void }) {
  const tr = useT()
  const [agentId, chooseAgent] = useVisitState(
    'connector.agent',
    () =>
      (
        state.agents.find((a) => a.id === state.policy.agentId && a.enabled) ??
        state.agents.find((a) => a.enabled) ??
        state.agents[0]
      )?.id ?? '',
  )
  const [ruleId, chooseRule] = useVisitState('connector.rule.' + saved.id, '')
  const selected = state.agents.find((a) => a.id === agentId)
  const linked = selected?.capabilityIds.includes(saved.id)
  const mapped = state.rules.filter((r) => r.capabilityId === saved.id)
  const available = mapped.filter((r) => r.enabled && r.keywords.some((word) => word.trim()))
  // Never silently switch an explicit choice when another editor disables it.
  const rule = ruleId ? available.find((r) => r.id === ruleId) : available[0]
  const keyword = rule?.keywords.find((word) => word.trim())?.trim()
  const toolIssue = !saved.enabled ? '能力已停用' : connectorIssue(saved, state.connections)
  const flowDisabled = selected?.flowId && !state.flows.some((f) => f.id === selected.flowId && f.enabled)
  function nextStep() {
    if (toolIssue) return { action: 'configure', hint: toolIssue }
    if (!selected) return { action: 'agent', hint: '请选择可用的智能体' }
    if (!selected.enabled) return { action: 'agent', hint: '智能体已停用，请启用或切换智能体。' }
    if (flowDisabled) return { action: 'agent', hint: '智能体绑定的流程未启用' }
    if (!linked) return { action: 'agent', hint: '请先为所选智能体授权。' }
    if (!mapped.length) return { action: 'map', hint: '已授权，请绑定意图并填写关键词。' }
    if (!available.length) return { action: 'map', hint: '请启用已绑定的意图或绑定新意图。' }
    if (!rule) return { action: 'select', hint: '原意图已失效，请重新选择试聊意图。' }
    return { action: 'sandbox', hint: '已授权并绑定意图。沙盒将预填关键词和模拟结果，确认后再发送。' }
  }
  const { action, hint } = nextStep()
  const button = (target: string) => (action === target ? 'btn primary sm' : 'btn sm')
  function rehearse() {
    if (action !== 'sandbox' || !selected || !keyword) return
    const sandbox = emptySandbox({
      tools: { [saved.id]: { kind: 'success', result: { message: tr('沙盒返回示例') } } },
    })
    go('simulator', undefined, 'voice')
    seedVisitState('voice.sandbox', sandbox)
    seedVisitState('voice.agent', selected.id)
    seedVisitState('voice.draft', keyword)
    seedVisitState('voice.read', false)
  }
  return (
    <section className="connector-next panel">
      <div>
        <b>{saved.name}</b>
        <p role="status">{tr(hint)}</p>
      </div>
      {!!state.agents.length && (
        <select
          aria-label={tr('选择智能体')}
          value={selected?.id ?? ''}
          onChange={(e) => chooseAgent(e.target.value)}
        >
          {!selected && (
            <option value="" disabled>
              {tr('选择智能体')}
            </option>
          )}
          {state.agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
              {!a.enabled
                ? ' · ' + tr('已停用')
                : a.capabilityIds.includes(saved.id)
                  ? ' · ' + tr('已授权')
                  : ''}
            </option>
          ))}
        </select>
      )}
      {!!available.length && (
        <select
          aria-label={tr('试聊意图')}
          value={rule?.id ?? ''}
          onChange={(e) => chooseRule(e.target.value)}
        >
          {!rule && (
            <option value="" disabled>
              {tr('试聊意图')}
            </option>
          )}
          {available.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name} · {r.type}
            </option>
          ))}
        </select>
      )}
      {!!toolIssue && (
        <button type="button" className="btn sm primary" onClick={configure}>
          {tr('配置能力')}
        </button>
      )}
      <button
        type="button"
        className={button('agent')}
        onClick={() => {
          go('agents', selected?.id)
          if (selected) seedVisitState('connector.capability', saved.id)
        }}
      >
        <KeyRound size={14} />
        {tr('能力授权')}
      </button>
      <button
        type="button"
        className={button('map')}
        onClick={() => {
          go('intents')
          seedVisitState('connector.capability', saved.id)
        }}
      >
        <Network size={14} />
        {tr('绑定意图')}
      </button>
      {!available.length && mapped.length === 1 && (
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            go('intents', mapped[0].id)
            seedVisitState('connector.capability', saved.id)
          }}
        >
          {tr('编辑意图')}
        </button>
      )}
      <button type="button" className={button('sandbox')} disabled={action !== 'sandbox'} onClick={rehearse}>
        <FlaskConical size={14} />
        {tr('沙盒试聊')}
      </button>
      <button type="button" className="icon-btn" aria-label={tr('收起接入指引')} onClick={close}>
        <X size={15} />
      </button>
    </section>
  )
}

function Importer({ onSelect, onClose }: { onSelect: (cap: Capability) => void; onClose: () => void }) {
  const tr = useT()

  const [json, setJson] = useState('')
  const [ops, setOps] = useState<ImportedOperation[]>([])
  const { busy, run, alert } = useMutation()
  return (
    <Modal title={tr('从 OpenAPI 导入')} width={575} onClose={onClose}>
      <div className="st st-form">
        {!ops.length ? (
          <>
            <p className="st-muted">
              {tr(
                '选择或粘贴 OpenAPI 3.x JSON 文件。在本机解析接口名称、描述、方法和地址。参数模板及鉴权需另行配置。',
              )}
            </p>
            <label className="st-file">
              <Upload size={16} />
              {tr('选择文件')}
              <input
                type="file"
                accept=".json,application/json"
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  if (file)
                    run(async () => {
                      if (file.size > 4 * 1024 * 1024) throw Error('请选择不超过 4 MB 的文件')
                      const content = await file.text()
                      setJson(content)
                      setOps(importOperations(content))
                    })
                }}
              />
            </label>
            <textarea
              aria-label="OpenAPI JSON"
              rows={10}
              className="mono"
              value={json}
              onChange={(e) => setJson(e.target.value)}
              placeholder='{"openapi":"3.1.0","servers":[{"url":"https://…"}],"paths":{…}}'
            />
            {alert}
            <footer className="st-submit">
              <button className="btn" onClick={onClose}>
                {tr('取消')}
              </button>
              <button
                className="btn primary"
                disabled={busy || !json.trim()}
                onClick={() => run(async () => setOps(importOperations(json)))}
              >
                <FileJson size={16} />
                {tr('解析接口')}
              </button>
            </footer>
          </>
        ) : (
          <>
            <div className="st-line">
              {tr('选择待注册的操作')}
              <button className="st-link" onClick={() => setOps([])}>
                {tr('更换文档')}
              </button>
            </div>
            <div className="st-perms">
              {ops.map((op) => (
                <button
                  className="st-ver"
                  key={op.method + op.path}
                  onClick={() =>
                    onSelect({
                      ...blank(),
                      name: op.name,
                      description: op.description,
                      method: op.method,
                      risk: op.method === 'GET' ? 'low' : 'medium',
                      url: op.url.replace(/\{([\w.-]+)\}/g, '{{$1}}'),
                    })
                  }
                >
                  <span>
                    <b>{op.name}</b>
                    <code>
                      {op.method} {op.path}
                    </code>
                    {!!op.required.length && (
                      <small>
                        {tr('必填参数 ·')} {op.required.join('、')}
                      </small>
                    )}
                  </span>
                  <ChevronRight size={15} />
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}

interface McpTool {
  name: string
  description?: string
  inputSchema?: object
}
function requiredArguments(tool: McpTool) {
  const schema = tool.inputSchema as
    { required?: unknown; properties?: Record<string, { type?: string }> } | undefined
  if (!Array.isArray(schema?.required)) return '{}'
  const names = schema.required.filter(
    (key): key is string =>
      typeof key === 'string' &&
      ['text', 'intent', 'orderId', 'address'].includes(key) &&
      (schema.properties?.[key]?.type ?? 'string') === 'string',
  )
  return JSON.stringify(Object.fromEntries(names.map((key) => [key, '{{' + key + '}}'])), null, 2)
}
interface AgentCard {
  name: string
  description: string
  url: string
  a2aVersion: '1.0' | '0.3'
  skills: string[]
}
function serviceURL(value: string | undefined) {
  if (!value || !/^https?:\/\/[^\s/{?#]+(?:[/?#]|$)/i.test(value) || !URL.canParse(value))
    throw Error('请使用完整、固定的服务地址')
  const url = new URL(value)
  if (url.username || url.password || url.hash) throw Error('接口地址不能包含凭证或锚点')
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw Error('请使用 HTTPS 或本机 HTTP 地址')
  return url
}

function CapabilityEditor({
  original,
  state,
  onClose,
  onSaved,
}: Pick<StudioProps, 'state'> & {
  original: Capability
  onClose: () => void
  onSaved: (cap: Capability) => void
}) {
  const tr = useT()

  const [draft, setDraft] = useState(original)
  const [clearSecret, setClearSecret] = useState(false)
  const [directory, setDirectory] = useState<{ tools: McpTool[]; nextPageToken?: string }>({ tools: [] })
  const { tools, nextPageToken } = directory
  const [card, setCard] = useState<AgentCard>()
  const [credentialReset, resetCredential] = useState(false)
  const [bindingChanged, setBindingChanged] = useState(false)
  const [test, setTest] = useState<Capability & { clearSecret: boolean }>()
  const [connectorForm, editConnector] = useState<'new' | Connection>()
  const drafts = useRef<Partial<Record<Protocol, Capability>>>({})
  const addresses = useRef(new Map<string, string>())
  const saving = useMutation()
  const discovery = useMutation()
  const busy = saving.busy || discovery.busy
  const update = (data: Partial<Capability>) => setDraft({ ...draft, ...data })
  const builtin = draft.kind === 'builtin'
  const sql = draft.kind === 'sql'
  const mcp = draft.kind === 'mcp'
  const a2a = draft.kind === 'a2a'
  const [exists] = useState(() => state.capabilities.some((c) => c.id === original.id))
  const connections = (state.connections ?? []).filter((c) => c.kind === draft.kind)
  const bound = !!draft.connectionId
  const connection = connections.find((c) => c.id === draft.connectionId)
  const unavailable = bound && !connection?.enabled
  const endpoint = bound ? connection?.url : draft.url
  const stored = !bound && !original.connectionId && original.hasSecret
  const moved = stored && original.url !== draft.url
  const reselected = stored && bindingChanged
  const needsToken = (moved || reselected) && !draft.secret?.trim() && !clearSecret
  const agents = state.agents.filter((a) => a.capabilityIds.includes(original.id))
  const mappings = state.rules.filter((r) => r.capabilityId === original.id)
  function resetResults() {
    setDirectory({ tools: [] })
    setCard(undefined)
    discovery.setError('')
    saving.setError('')
  }
  function bind(id: string) {
    resetResults()
    setBindingChanged(true)
    resetCredential(false)
    // Remember only addresses. A draft credential must never follow a change
    // of destination, even if the new connector uses the same protocol.
    const addressKey = (id = '') => draft.kind + ':' + id
    addresses.current.set(addressKey(draft.connectionId), draft.url || '')
    update({
      connectionId: id || undefined,
      url: addresses.current.get(addressKey(id)) ?? (id && bound && draft.kind === 'http' ? draft.url : ''),
      secret: undefined,
    })
  }
  function check(testing = false) {
    if (!draft.id.match(/^[A-Za-z0-9_.:-]{1,128}$/))
      throw Error('仅支持英文字母、数字、点号、下划线、冒号和短横线')
    if (!exists && state.capabilities.some((c) => c.id === draft.id)) throw Error('能力标识已存在')
    if (!testing && !draft.name.trim()) throw Error('请填写能力名称')
    if (builtin) return
    if (unavailable) throw Error('请选择已启用的连接器')
    if (sql) {
      if (!draft.source || !/^[A-Za-z][\w-]{0,63}$/.test(draft.source))
        throw Error('请填写有效的 SQL 数据源别名')
      lookupQuery(draft.query)
    } else serviceURL(endpoint)
    if (draft.replyPath && !/^[\w-]+(?:\.[\w-]+)*$/.test(draft.replyPath))
      throw Error('请用点号分隔回复字段，例如 data.status')
    if (bound && draft.kind === 'http') {
      const path = draft.url || ''
      if (
        path !== path.trim() ||
        /^(?:\/?[a-z][a-z\d+.-]*:|\/\/)|[\\#]/i.test(path) ||
        /(?:^|\/)\.{1,2}(?:\/|$)/.test(path.split('?')[0])
      )
        throw Error('请填写相对路径，不能包含完整地址或上级目录')
    }
    if (needsToken)
      throw Error(
        reselected ? '重新选择独立配置后，请重新填写或清除已存令牌。' : '修改服务地址后请重新填写凭证',
      )
    if (mcp && !draft.tool?.trim()) throw Error('请填写工具名')
    if (!Number.isInteger(draft.timeoutMs) || draft.timeoutMs < 100 || draft.timeoutMs > 120000)
      throw Error('超时应为 100–120000 毫秒')
    for (const [key, label] of [
      ['body', '参数模板'],
      ['schema', '输入 Schema'],
    ] as const) {
      const value = draft[key]?.trim()
      if (!value) continue
      try {
        const parsed = JSON.parse(value)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error()
      } catch {
        throw Error(tr(label) + tr(' 需要填写有效的 JSON 对象'))
      }
    }
    if (a2a && draft.body?.trim()) {
      const body = JSON.parse(draft.body)
      if (typeof body.text !== 'string' || !body.text.trim()) throw Error('A2A 消息必须包含非空 text 字段')
    }
    if (draft.url?.replace(/\{\{\s*(?:text|orderId|address|intent)\s*\}\}/g, '').match(/[{}]/))
      throw Error('请将路径变量改为可用的参数，或填写固定值。')
  }
  function candidate(testing = false) {
    check(testing)
    const item = {
      ...draft,
      name: draft.name.trim() || (sql ? draft.source! : serviceURL(endpoint).hostname.slice(0, 100)),
      url: bound && (mcp || a2a) ? '' : draft.url,
      secret: bound ? undefined : draft.secret?.trim() || undefined,
      clearSecret: !bound && clearSecret,
      body: a2a && !draft.body?.trim() ? defaultMessage : draft.body,
    }
    delete item.hasSecret
    if (builtin) delete item.secret
    return item
  }
  function discover(pageToken?: string) {
    if (busy) return
    if (!pageToken) resetResults()
    discovery.run(async () => {
      if (unavailable) throw Error('请选择已启用的连接器')
      const current = serviceURL(endpoint)
      const args = connection
        ? { id: draft.id, connectionId: connection.id, url: connection.url }
        : {
            url: draft.url,
            secret: draft.secret?.trim() || undefined,
            id: exists && !clearSecret && !moved && !reselected ? original.id : undefined,
          }
      const signal = AbortSignal.timeout(20000)
      if (mcp) {
        const res = await api<typeof directory>(
          '/mcp/discover',
          { ...args, paged: true, pageToken },
          'POST',
          signal,
        )
        if (!res.tools.length && !res.nextPageToken) throw Error('此服务未返回工具')
        setDirectory(res)
      } else if (a2a) {
        const result = await api<AgentCard>('/a2a/discover', args, 'POST', signal)
        const target = serviceURL(result.url)
        if (bound && current.href !== target.href)
          throw Error('卡片公布了其他端点，请先修改连接器的服务地址。')
        if (current.origin !== target.origin && (args.secret || (args.id && stored)))
          throw Error('A2A 服务地址与卡片不同源，请勿转发凭据')
        const changed = !bound && result.url !== draft.url
        if (changed && draft.secret) resetCredential(true)
        setCard(result)
        update({
          name: draft.name.trim() || result.name.slice(0, 100),
          description: draft.description.trim() || result.description?.slice(0, 50000) || '',
          url: bound ? '' : result.url,
          a2aVersion: result.a2aVersion,
          secret: changed ? '' : draft.secret,
        })
      }
    })
  }
  return (
    <Modal title={exists ? tr('配置能力') : tr('注册能力')} width={670} onClose={() => !busy && onClose()}>
      <form
        className="st st-form connector-editor"
        aria-busy={busy}
        inert={busy}
        onChange={() => saving.setError('')}
        onSubmit={(e) => {
          e.preventDefault()
          if (busy || test) return
          saving.run(async () => {
            const item = candidate()
            await api('/capabilities', item, 'POST', AbortSignal.timeout(15000))
            if (!saving.isCurrent()) return
            toast(exists ? '能力已更新' : '已注册能力，请到智能体中授权')
            onSaved(item)
          })
        }}
      >
        {!exists && (
          <ButtonGroup variant="segment" className="st-tabs">
            {(['http', 'sql', 'mcp', 'a2a'] as const).map((kind) => {
              const Icon = kinds[kind].icon
              return (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={draft.kind === kind}
                  onClick={() => {
                    if (kind !== draft.kind) {
                      resetResults()
                      resetCredential(false)
                      if (draft.kind !== 'builtin')
                        drafts.current[draft.kind] = { ...draft, secret: undefined }
                      setDraft(drafts.current[kind] || blank(kind))
                    }
                  }}
                >
                  <Icon size={16} />
                  {tr(kinds[kind].title)}
                </button>
              )
            })}
          </ButtonGroup>
        )}
        <div className="st-pair">
          <label className="field">
            {tr('能力名称')}
            <input
              required
              maxLength={100}
              data-initial-focus
              value={draft.name}
              placeholder={tr('例如 库存查询')}
              onChange={(e) => update({ name: e.target.value })}
            />
          </label>
          <label className="field">
            {tr('能力标识')}
            <input
              required
              className="mono"
              disabled={exists}
              maxLength={128}
              pattern="[A-Za-z0-9_.:\-]+"
              title={tr('仅支持英文字母、数字、点号、下划线、冒号和短横线')}
              value={draft.id}
              onChange={(e) => update({ id: e.target.value.trim() })}
            />
          </label>
        </div>
        <label className="field">
          {tr('业务描述')}
          <textarea
            rows={2}
            value={draft.description}
            onChange={(e) => update({ description: e.target.value })}
          />
        </label>
        {sql && <SqlFields draft={draft} update={update} />}
        {!builtin && !sql && (
          <>
            <div className="connector-binding">
              <label className="field">
                {tr('连接器')}
                <select
                  value={draft.connectionId || ''}
                  aria-label={tr('连接器')}
                  onChange={(e) => bind(e.target.value)}
                >
                  <option value="">{tr('独立配置')}</option>
                  {bound && !connection && (
                    <option value={draft.connectionId} disabled>
                      {tr('连接器不可用')}
                    </option>
                  )}
                  {connections.map((c) => (
                    <option key={c.id} value={c.id} disabled={!c.enabled}>
                      {c.name} · {c.id}
                      {!c.enabled && ' · ' + tr('已停用')}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className="btn sm" onClick={() => editConnector(connection ?? 'new')}>
                {connection ? <Plug size={14} /> : <CirclePlus size={14} />}
                {tr(connection ? '编辑连接器' : '新增连接器')}
              </button>
            </div>
            {!bound && (
              <p className="st-muted connector-hint">
                {tr('独立配置只用于当前能力。多个能力共用地址和认证时，请选择或新增连接器。')}
              </p>
            )}
            {bound && (
              <div className="connector-target">
                {unavailable ? (
                  <p className="connector-caution" role="alert">
                    {tr('请选择已启用的连接器')}
                  </p>
                ) : (
                  <>
                    <p>{tr('服务地址和认证由连接器管理。')}</p>
                    {draft.kind === 'http' && <code>{connection?.url}</code>}
                    {original.hasSecret && !original.connectionId && (
                      <p className="connector-caution">{tr('保存绑定时会移除原来的独立令牌。')}</p>
                    )}
                  </>
                )}
              </div>
            )}
            <div className="st-endpoint">
              {draft.kind === 'http' && (
                <label className="field">
                  {tr('方法')}
                  <select
                    value={draft.method}
                    onChange={(e) => update({ method: e.target.value as Capability['method'] })}
                  >
                    {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                </label>
              )}
              {a2a && (
                <label className="field">
                  {tr('协议版本')}
                  <select
                    value={draft.a2aVersion || '1.0'}
                    onChange={(e) => update({ a2aVersion: e.target.value as Capability['a2aVersion'] })}
                  >
                    <option value="1.0">1.0</option>
                    <option value="0.3">0.3</option>
                  </select>
                </label>
              )}
              <label className="field">
                {tr(mcp ? 'MCP 服务地址' : a2a ? 'A2A 服务地址' : bound ? '相对路径' : '请求地址')}
                <input
                  required={!bound}
                  readOnly={bound && (mcp || a2a)}
                  type={bound && draft.kind === 'http' ? 'text' : 'url'}
                  maxLength={4096}
                  className="mono"
                  value={(bound && (mcp || a2a) ? endpoint : draft.url) || ''}
                  placeholder={
                    mcp
                      ? 'https://example.org/mcp'
                      : a2a
                        ? 'https://example.org/.well-known/agent-card.json'
                        : bound
                          ? '/orders/{{orderId}}?details=1'
                          : 'https://example.org/orders/{{orderId}}'
                  }
                  onChange={(e) => {
                    resetResults()
                    if (draft.secret) resetCredential(true)
                    update({ url: e.target.value, secret: '' })
                  }}
                />
              </label>
            </div>
            {a2a && (
              <div className="connector-discovery">
                {!bound && (
                  <p className="st-muted">
                    {tr('填写站点根地址或 Agent Card 地址进行发现，也可以直接填写 JSON-RPC 端点。')}
                  </p>
                )}
                <button
                  type="button"
                  className="btn"
                  onClick={() => discover()}
                  disabled={busy || !endpoint || unavailable || !!needsToken}
                >
                  <CloudDownload size={15} />
                  {tr('发现智能体')}
                </button>
              </div>
            )}
            {a2a && card && (
              <section className="connector-card" role="status">
                <h4>
                  <Bot size={16} />
                  {card.name}
                  <small>A2A {card.a2aVersion}</small>
                </h4>
                <code>{card.url}</code>
                {!!card.skills.length && (
                  <div>
                    {card.skills.map((skill, i) => (
                      <span key={i} className="tag">
                        {skill}
                      </span>
                    ))}
                  </div>
                )}
              </section>
            )}
            {a2a && discovery.alert}
            {!bound && (
              <label className="field">
                {tr('Bearer 令牌')}
                <input
                  type="password"
                  maxLength={4096}
                  autoComplete="new-password"
                  disabled={clearSecret}
                  value={draft.secret || ''}
                  onChange={(e) => {
                    if (mcp) setDirectory({ tools: [] })
                    discovery.setError('')
                    resetCredential(false)
                    update({ secret: e.target.value })
                  }}
                  placeholder={
                    clearSecret
                      ? tr('保存时将清除已存令牌')
                      : reselected
                        ? tr('请重新填写令牌')
                        : moved
                          ? tr('地址已变更，请重新填写')
                          : stored
                            ? tr('已加密保存，留空保留原值')
                            : tr('选填，使用服务端凭证库保存')
                  }
                />
              </label>
            )}
            {(credentialReset || needsToken) && (
              <p className="connector-caution" role="status">
                {reselected
                  ? tr('重新选择独立配置后，请重新填写或清除已存令牌。')
                  : tr('地址已更改，令牌不会转发。需要鉴权时请重新填写。')}
              </p>
            )}
            {stored && (
              <Toggle
                checked={clearSecret}
                onChange={(value) => {
                  setClearSecret(value)
                  resetCredential(false)
                  setDirectory({ tools: [] })
                  update({ secret: '' })
                }}
              >
                {tr('清除已存令牌')}
              </Toggle>
            )}
            {mcp && (
              <>
                <div className="st-endpoint">
                  <label className="field">
                    {tr('工具名称')}
                    <input
                      required
                      className="mono"
                      value={draft.tool || ''}
                      onChange={(e) => update({ tool: e.target.value })}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy || !endpoint || unavailable || !!needsToken}
                    onClick={() => discover()}
                  >
                    <CloudDownload size={15} />
                    {tr('发现工具')}
                  </button>
                </div>
                {discovery.alert}
                {nextPageToken && (
                  <div className="connector-discovery">
                    <p>{tr('仅加载当前页。点「发现工具」可回到首页。')}</p>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={busy || unavailable || !!needsToken}
                      onClick={() => discover(nextPageToken)}
                    >
                      {tr('下一页工具')} <ChevronRight size={14} />
                    </button>
                  </div>
                )}
                {!!tools.length && (
                  <label className="field">
                    {tr('选择工具')}
                    <select
                      aria-label={tr('选择工具')}
                      value={tools.some((t) => t.name === draft.tool) ? draft.tool : ''}
                      onChange={(e) => {
                        const tool = tools.find((t) => t.name === e.target.value)
                        if (tool)
                          update({
                            tool: tool.name,
                            name:
                              !draft.name || draft.name === draft.tool ? tool.name.slice(0, 100) : draft.name,
                            description: tool.description || draft.description,
                            schema: JSON.stringify(tool.inputSchema || {}, null, 2),
                            body: !exists && draft.body === '{}' ? requiredArguments(tool) : draft.body,
                          })
                      }}
                    >
                      <option disabled value="">
                        {tr('选择要注册的工具')}
                      </option>
                      {tools.map((t) => (
                        <option key={t.name}>{t.name}</option>
                      ))}
                    </select>
                  </label>
                )}
              </>
            )}
          </>
        )}
        {!builtin && (
          <>
            {(sql || draft.kind === 'http') && (
              <label className="field">
                {tr('回复字段（可选）')}
                <input
                  className="mono"
                  value={draft.replyPath ?? ''}
                  maxLength={256}
                  placeholder={sql ? 'rows.0.status' : 'data.status'}
                  onChange={(e) => update({ replyPath: e.target.value || undefined })}
                />
                <small className="st-muted">{tr('用点号选择返回值中的文本或数字。留空沿用默认回复。')}</small>
              </label>
            )}
            <details className="st-template" open={!!draft.schema || (!exists && !mcp && !sql)}>
              <summary>{tr('参数模板与校验')}</summary>
              <label className="field">
                {sql
                  ? tr('绑定参数')
                  : mcp
                    ? tr('工具参数')
                    : a2a
                      ? tr('消息模板')
                      : draft.method === 'GET'
                        ? tr('查询参数')
                        : tr('请求体')}
                （JSON）
                <textarea
                  className="mono"
                  rows={3}
                  placeholder={a2a ? defaultMessage : '{"id":"{{orderId}}"}'}
                  value={draft.body || ''}
                  onChange={(e) => update({ body: e.target.value })}
                />
                <small className="st-muted">
                  {tr('可用变量')} {'{{text}}、{{orderId}}、{{address}}、{{intent}}'}
                  {sql ? (
                    tr('。留空按同名参数绑定。')
                  ) : a2a ? (
                    <>
                      <br />
                      {tr('仅发送 text 字段。模板留空时使用客户原话。')}
                    </>
                  ) : (
                    <>
                      {tr('。留空会发送全部输入，')}
                      {'{}'} {tr('表示空参数。')}
                    </>
                  )}
                </small>
              </label>
              <label className="field">
                {tr('输入 Schema（可选）')}
                <textarea
                  className="mono"
                  rows={3}
                  placeholder='{"type":"object","required":["id"]}'
                  value={draft.schema || ''}
                  onChange={(e) => update({ schema: e.target.value })}
                />
              </label>
            </details>
          </>
        )}
        <div className="st-pair">
          <label className="field">
            {tr('风险等级')}
            <select
              disabled={builtin}
              value={draft.risk}
              onChange={(e) => update({ risk: e.target.value as Capability['risk'] })}
            >
              {Object.entries(riskLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {tr(label)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {tr('超时（毫秒）')}
            <input
              type="number"
              required
              min="100"
              max="120000"
              value={draft.timeoutMs}
              onChange={(e) => update({ timeoutMs: +e.target.value })}
            />
          </label>
        </div>
        <div className="st-actions">
          <Toggle checked={draft.enabled} onChange={(enabled) => update({ enabled })}>
            {tr('启用能力')}
          </Toggle>
          {!builtin && !sql && (
            <Toggle checked={!!draft.idempotent} onChange={(idempotent) => update({ idempotent })}>
              {tr('接口支持幂等')}
            </Toggle>
          )}
        </div>
        {exists && (
          <p className="st-muted">
            {tr('已授权给')} {agents.length} {tr('个智能体，关联')} {mappings.length} {tr('条意图规则。')}
          </p>
        )}
        {saving.alert}
        <footer className="st-submit">
          {exists && !builtin && (
            <Remove
              name={original.name}
              path={'/capabilities/' + encodeURIComponent(original.id)}
              onClose={onClose}
            />
          )}
          {!builtin && (
            <button
              type="button"
              className="btn"
              disabled={busy || unavailable}
              onClick={() => saving.run(async () => setTest(candidate(true)))}
            >
              <FlaskConical size={15} />
              {tr('测试能力')}
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={busy || unavailable}>
            <Save size={15} />
            {tr('保存能力')}
          </button>
        </footer>
      </form>
      {connectorForm && draft.kind !== 'builtin' && draft.kind !== 'sql' && (
        <ConnectionForm
          original={connectorForm === 'new' ? undefined : connectorForm}
          protocol={draft.kind}
          linked={
            connectorForm === 'new'
              ? []
              : state.capabilities.filter((c) => c.connectionId === connectorForm.id).map((c) => c.name)
          }
          back={() => editConnector(undefined)}
          onSaved={(id) => {
            if (id !== draft.connectionId) bind(id)
            else resetResults()
          }}
        />
      )}
      {test && (
        <ConnectorTest
          capability={test}
          connection={connection}
          confirmAll={state.policy.approval === 'all'}
          onReplyPath={(replyPath) => {
            update({ replyPath })
            setTest(undefined)
          }}
          onClose={() => setTest(undefined)}
        />
      )}
    </Modal>
  )
}
