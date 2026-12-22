import { CopyButton } from './CopyButton'
import { ApprovalDag } from './ApprovalDag'
import { ExplorationCard, ExplorationSettings, explorationKey } from './Exploration'
import { sessionTraces } from '../sessionApm'
import { dashboardFilter, carryFilter, matchesSession, ranges, DashboardFilter } from './DashboardFilter'
import { SessionApm } from './SessionApm'
import {
  currentDraft,
  openMessage,
  latestSession,
  seedVisitState,
  useVisibleSession,
  useVisitState,
  visit,
} from './navigation'
import { routeResult, validSequence } from '../routing'
import { IntentSequence } from './IntentSequence'
import { SandboxEvaluationDialog } from './SandboxEvaluation'
import { eventLabels } from './eventLabels'
import { phoneSummary } from './phoneView'
import { useT } from './i18n'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Activity,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  Copy,
  Download,
  FlaskConical,
  History,
  ListFilter,
  LoaderCircle,
  Link2,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Square,
  Trash2,
  UserRound,
  X,
  XCircle,
} from 'lucide-react'
import type { Evaluation, EventRecord, Intent, Session, State, Task } from '../shared'
import {
  api,
  navigateHash,
  Avatar,
  Empty,
  failed,
  format,
  Json,
  Modal,
  stamp,
  Status,
  toast,
  type PageProps,
} from './ui'
import './operations.css'

export function Operations(props: PageProps) {
  if (props.page === 'executions') return <Executions {...props} />
  if (props.page === 'trace') return <Trace {...props} />
  return <Evaluations {...props} />
}

function SearchBox({
  value,
  set,
  placeholder,
}: {
  value: string
  set: (value: string) => void
  placeholder: string
}) {
  return (
    <label className="op-search">
      <Search size={15} />
      <input
        type="search"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  )
}
type Tab = { name: string; key: string; count?: number }
function Tabs({
  tabs,
  selected,
  onChange,
}: {
  tabs: Tab[]
  selected: string
  onChange: (value: string) => void
}) {
  return (
    <div className="op-tabs">
      {tabs.map((t) => (
        <button key={t.key} aria-pressed={selected === t.key} onClick={() => onChange(t.key)}>
          {t.name}
          {t.count !== undefined && <small>{t.count}</small>}
        </button>
      ))}
    </div>
  )
}
function CopyKey({ value }: { value: string }) {
  const tr = useT()
  return (
    <CopyButton text={value} title={tr('复制 ') + value} aria-label={tr('复制 ') + value} className="op-copy">
      <code className="ellipsis">{value}</code>
      <Copy size={13} />
    </CopyButton>
  )
}
function duration(ms: number) {
  if (ms < 1000) return ms + ' ms'
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' s'
  return Math.floor(ms / 60000) + ' min ' + Math.floor((ms / 1000) % 60) + ' s'
}
function clock(ms: number) {
  return stamp(ms, true) + '.' + String(ms % 1000).padStart(3, '0')
}
function includes(value: string, q: string) {
  return value.toLowerCase().includes(q.trim().toLowerCase())
}
function download(data: unknown, name: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name + '.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
function DetailHeading({ children, link }: { children: ReactNode; link?: ReactNode }) {
  return (
    <div className="between op-section-title">
      <h3>{children}</h3>
      {link}
    </div>
  )
}
function OpenSession({ open, session }: { open: () => void; session: Session }) {
  return (
    <button className="op-link" onClick={open}>
      <Avatar s={session} size={22} />
      <span className="ellipsis">{session.name}</span>
      <ArrowUpRight size={13} />
    </button>
  )
}

const taskGroups = [
  { key: 'all', name: '全部', statuses: [] },
  { key: 'approval', name: '待审批', statuses: ['waiting_approval'] },
  { key: 'live', name: '进行中', statuses: ['running', 'verifying', 'queued', 'paused'] },
  { key: 'issues', name: '异常', statuses: ['failed', 'uncertain'] },
  { key: 'done', name: '已完成', statuses: ['completed'] },
  { key: 'cancelled', name: '已取消', statuses: ['cancelled'] },
]
function useSubTab({ sub, onSub }: PageProps, allowed: string[]) {
  const current = sub && allowed.includes(sub) ? sub : 'all'
  const [tab, setTab] = useState(current)
  useEffect(() => setTab(current), [current])
  return [
    tab,
    (key: string) => {
      setTab(key)
      onSub?.(key)
    },
  ] as const
}
// Search may contain customer data. Share the tab's draft lifetime so logout
// clears every visit, including older browser entries for the same account.
function useOpRoute({ page }: PageProps) {
  const [, redraw] = useState(0)
  const [path, query] = location.hash.slice(1).split('?')
  const [, id] = path.split('/')
  const params = new URLSearchParams(query)
  const field = page + '.query'
  const q = currentDraft<string>(field) ?? ''
  function change(
    target: string | undefined,
    filters: Record<string, string | undefined>,
    search = q,
    replace = false,
  ) {
    const next = new URLSearchParams()
    for (const [name, value] of Object.entries(filters)) if (value) next.set(name, value)
    const hash = '#' + page + (target ? '/' + target : '') + (next.size ? '?' + next : '')
    const scope = dashboardFilter()
    if (hash !== location.hash) navigateHash(hash, replace)
    if (page === 'executions' && !replace) carryFilter(scope)
    seedVisitState(field, search)
    redraw((n) => n + 1)
  }
  return { id, params, q, change }
}
function CopyDetail({ path }: { path: string }) {
  const tr = useT()
  return (
    <CopyButton
      className="icon-btn op-permalink"
      aria-label={tr('复制详情链接')}
      title={tr('复制详情链接')}
      text={location.origin + location.pathname + '#' + path}
      success={tr('详情链接已复制')}
    >
      <Link2 size={15} />
    </CopyButton>
  )
}

function revealRow(panel: HTMLDivElement | null) {
  const row = panel?.querySelector<HTMLElement>('[aria-pressed=true]')
  if (!panel || !row) return
  const top = row.getBoundingClientRect().top - panel.getBoundingClientRect().top
  if (top < 40 || top + row.offsetHeight > panel.clientHeight)
    panel.scrollTop += top - panel.clientHeight / 2 + row.offsetHeight / 2
}

function Executions(props: PageProps) {
  const tr = useT()
  const { state, go } = props
  const { id, params, q, change } = useOpRoute(props)
  const [settings, showSettings] = useState(false)
  const [explorationVersion, refreshExploration] = useState(0)
  const admin = props.user?.role === 'admin'
  const hasReceipt = admin && state.tasks.some((t) => t.receipt)
  const groups = hasReceipt
    ? [
        ...taskGroups.slice(0, 2),
        { key: 'receipts', name: '端侧待审', statuses: ['waiting_approval'] },
        ...taskGroups.slice(2),
      ]
    : taskGroups
  const tab = groups.find((g) => g.key === params.get('tab'))?.key || 'all'
  const cap = params.get('cap') || ''
  const filters = { tab: params.has('tab') ? tab : undefined, cap }
  const viewport = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (id) revealRow(viewport.current)
  }, [id])
  const scope = dashboardFilter()
  const cutoff = scope ? Date.now() - ranges[scope.range] : 0
  function reset(target?: string) {
    seedVisitState('dashboard.filter', undefined)
    change(target, {}, '', true)
  }
  const sessions = new Map(state.sessions.map((s) => [s.id, s]))
  const names = new Map(state.capabilities.map((c) => [c.id, c.name]))
  function inScope(t: Task) {
    if (!scope) return true
    const s = sessions.get(t.sessionId)
    return (
      s &&
      s.updatedAt >= cutoff &&
      t.updatedAt >= cutoff &&
      matchesSession(s, scope) &&
      (scope.metric !== 'failures' || t.status === 'failed')
    )
  }
  const filtered = state.tasks.filter(
    (t) =>
      inScope(t) &&
      (!cap || t.capabilityId === cap) &&
      includes(
        [
          t.id,
          t.sessionId,
          t.capabilityId,
          names.get(t.capabilityId),
          sessions.get(t.sessionId)?.name,
          t.input.orderId,
          admin ? t.receipt?.receiptId : undefined,
        ].join(' '),
        q,
      ),
  )
  const match = (task: Task, key: string) =>
    key === 'receipts'
      ? !!task.receipt && !task.receipt.review && task.status === 'waiting_approval'
      : key === 'all' || groups.find((g) => g.key === key)?.statuses.includes(task.status)
  const tabs = groups.map((g) => ({
    ...g,
    name: tr(g.name),
    count: filtered.filter((t) => match(t, g.key)).length,
  }))
  const rows = filtered.filter((t) => match(t, tab))
  const selected = id ? state.tasks.find((t) => t.id === id) : rows[0]
  const pin = () => {
    if (!id && selected) change(selected.id, filters, q, true)
  }
  function select(task: Task) {
    change(task.id, filters)
    if (matchMedia('(max-width: 880px)').matches)
      requestAnimationFrame(() => document.querySelector('.op-detail')?.scrollIntoView({ block: 'start' }))
  }
  return (
    <div className="page op-page">
      <div className="page-head">
        <div>
          <h1>{tr('业务操作')}</h1>
          <p>
            {tr(
              admin
                ? '跟踪会话触发的查单、退款等操作，审批请求或复核端侧回执。'
                : '查看会话触发的查单、退款等操作，跟踪处理进度和结果。',
            )}
          </p>
        </div>
        <div className="op-actions">
          {admin && (
            <button className="btn" type="button" onClick={() => showSettings(true)}>
              <FlaskConical size={16} />
              {tr('沙箱探索')}
            </button>
          )}
          <button
            className="btn"
            type="button"
            disabled={!rows.length}
            onClick={() => download(rows, 'servicecat-tasks')}
          >
            <Download size={16} />
            {tr('导出记录')}
          </button>
        </div>
      </div>
      {admin && settings && (
        <ExplorationSettings
          models={state.models}
          close={() => showSettings(false)}
          saved={() => refreshExploration((n) => n + 1)}
        />
      )}
      <div className="op-split">
        <section className="panel op-main">
          {scope && (
            <DashboardFilter
              scope={scope}
              agent={state.agents.find((a) => a.id === scope.agent)?.name}
              clear={() => reset()}
            />
          )}
          <div className="op-tools">
            <SearchBox
              value={q}
              set={(text) => change(undefined, filters, text, true)}
              placeholder={tr('搜索客户、订单号或任务 ID')}
            />
            <label className="op-select">
              <ListFilter size={14} />
              <select
                value={cap}
                onChange={(e) => change(undefined, { ...filters, cap: e.target.value }, q, true)}
                aria-label={tr('筛选能力')}
              >
                <option value="">{tr('所有能力')}</option>
                {Array.from(new Set(state.tasks.map((t) => t.capabilityId))).map((id) => (
                  <option key={id} value={id}>
                    {names.get(id) || id}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <Tabs tabs={tabs} selected={tab} onChange={(next) => change(undefined, { tab: next, cap })} />
          {(q || cap || tab !== 'all') && (
            <div className="op-context">
              <span>
                {tr('匹配')} {rows.length} {tr('条记录')}
              </span>
              <button onClick={() => reset()}>{tr('清除筛选')}</button>
            </div>
          )}
          <div className="op-rows" ref={viewport}>
            <div className="op-grid op-jobs op-labels">
              <span>{tr('操作名称')}</span>
              <span>{tr('来源会话')}</span>
              <span>{tr('状态')}</span>
              <span>{tr('更新时间')}</span>
            </div>
            {rows.map((t) => {
              const s = sessions.get(t.sessionId)
              return (
                <button
                  className="op-grid op-jobs op-selectable"
                  key={t.id}
                  aria-pressed={t === selected}
                  onClick={() => select(t)}
                >
                  <span className="op-stack">
                    <strong className="ellipsis">{names.get(t.capabilityId) || t.capabilityId}</strong>
                    <code className="ellipsis" title={t.id}>
                      {t.id}
                    </code>
                  </span>
                  <span className="op-stack">
                    <span className="ellipsis">{s?.name || tr('会话已移除')}</span>
                    <small>
                      {t.sandbox ? tr('沙盒') + ' · ' : s?.demo ? tr('示例 · ') : ''}
                      {t.sessionId}
                    </small>
                  </span>
                  {admin && t.receipt ? (
                    <span className="op-stack">
                      <Status value={t.status} />
                      <small>{tr(t.receipt.review ? '端侧已执行' : '审核回执')}</small>
                    </span>
                  ) : (
                    <Status value={t.status} />
                  )}
                  <span className="op-stack">
                    <span>{stamp(t.updatedAt, true)}</span>
                    <small>
                      {new Date(t.updatedAt).toLocaleDateString(document.documentElement.lang || 'zh-CN')}
                    </small>
                  </span>
                </button>
              )
            })}
            {!rows.length && (
              <Empty>
                {state.tasks.length
                  ? tr('没有符合条件的业务操作')
                  : tr('在实时会话中查询订单后，可在这里查看操作记录。')}
              </Empty>
            )}
          </div>
        </section>
        {selected ? (
          <TaskDetail
            key={selected.id}
            {...props}
            task={selected}
            explorationVersion={explorationVersion}
            configure={() => showSettings(true)}
            pin={pin}
            go={(page, key) => {
              pin()
              go(page, key)
            }}
            outside={!rows.includes(selected)}
            showTask={() => reset(selected.id)}
            next={rows.length ? () => select(rows[0]) : undefined}
          />
        ) : (
          <aside className="panel op-detail">
            {id ? (
              <div className="op-recover" role="status">
                <p>{tr('任务不存在或无法访问')}</p>
                <button className="btn sm" onClick={() => reset()}>
                  {tr('返回全部操作')}
                </button>
              </div>
            ) : (
              <Empty>{tr('选择一条记录查看操作详情')}</Empty>
            )}
          </aside>
        )}
      </div>
    </div>
  )
}

const controls = {
  approve: { label: '批准执行', icon: ShieldCheck },
  cancel: { label: '取消任务', icon: Square },
  pause: { label: '暂停', icon: Pause },
  resume: { label: '继续', icon: Play },
  retry: { label: '重试', icon: RefreshCw },
}
type Control = keyof typeof controls
function TaskDetail({
  state,
  go,
  user,
  task: t,
  explorationVersion,
  configure,
  pin,
  outside,
  showTask,
  next,
}: PageProps & {
  task: Task
  explorationVersion: number
  configure: () => void
  pin: () => void
  outside: boolean
  showTask: () => void
  next?: () => void
}) {
  const tr = useT()
  const [confirm, ask] = useState<Control>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const session = state.sessions.find((s) => s.id === t.sessionId)
  const intent = session?.intents.find((i) => i.id === t.intentId)
  const cap = state.capabilities.find((c) => c.id === t.capabilityId)
  const connection = cap?.connectionId && state.connections?.find((c) => c.id === cap.connectionId)
  const events = state.events.filter((e) => e.taskId === t.id)
  const name = cap?.name || t.capabilityId
  const permitted: Control[] = []
  if (t.status === 'waiting_approval') permitted.push('approve')
  if (t.status === 'queued') permitted.push('pause')
  if (t.status === 'paused') permitted.push('resume')
  if (t.status === 'failed' && t.safe) permitted.push('retry')
  if (
    ['queued', 'waiting_approval', 'paused'].includes(t.status) ||
    (t.status === 'running' && (cap?.kind === 'builtin' || (cap?.kind === 'http' && cap.method === 'GET')))
  )
    permitted.push('cancel')
  if ((user && user.role !== 'admin') || t.receipt) permitted.length = 0
  const decision =
    user?.role === 'admin' &&
    !t.sandbox &&
    (t.status === 'waiting_approval' || t.approval === true || !!t.receipt)
  async function act(action: Control) {
    pin()
    setError('')
    setBusy(true)
    try {
      await api('/tasks/' + t.id + '/' + action, {})
      ask(undefined)
      toast(action === 'approve' ? tr('已批准，任务将按队列执行') : tr('操作已提交'))
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('操作失败'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <aside className="panel op-detail">
      <div className="between">
        <h2 className="ellipsis">
          {t.sandbox && tr('沙盒') + ' · '}
          {name}
        </h2>
        <Status value={t.status} />
      </div>
      <div className="op-id">
        <CopyKey value={t.id} />
        <CopyDetail path={'executions/' + t.id} />
      </div>
      {outside && (
        <div className="op-outside" role="status">
          {tr('当前任务不在筛选结果中')}
          <div className="op-actions">
            <button onClick={showTask}>{tr('定位当前任务')}</button>
            {next && <button onClick={next}>{tr('查看下一项')}</button>}
          </div>
        </div>
      )}
      {decision && (
        <ApprovalDag
          state={state}
          task={t}
          go={go}
          pin={pin}
          busy={busy}
          confirm={(choice) => {
            setError('')
            ask(choice)
          }}
        />
      )}
      {!!permitted.length && !(decision && t.status === 'waiting_approval') && (
        <div className="op-actions">
          {permitted.map((k) => {
            const { icon: Icon, label } = controls[k]
            return (
              <button
                key={k}
                className={'btn sm ' + (k === 'cancel' ? 'danger' : 'primary')}
                disabled={busy}
                onClick={() => {
                  setError('')
                  if (k === 'pause' || k === 'resume') void act(k)
                  else {
                    // The default selection follows the live queue until the user acts.
                    pin()
                    ask(k)
                  }
                }}
              >
                <Icon size={14} />
                {tr(label)}
              </button>
            )
          })}
        </div>
      )}
      {t.status === 'uncertain' && (
        <p className="op-warning">{tr('结果未确认，请在业务系统中核实。为避免重复执行，已禁止直接重试。')}</p>
      )}
      {t.error && <p className="op-error">{t.error}</p>}
      {!confirm && error && (
        <p role="alert" className="op-error">
          {error}
        </p>
      )}
      {decision && (
        <ExplorationCard
          key={explorationKey(state, t, explorationVersion)}
          taskId={t.id}
          pending={t.status === 'waiting_approval'}
          models={state.models}
          configure={configure}
          pin={pin}
        />
      )}
      <dl className="op-facts">
        {session && (
          <>
            <dt>{tr('来源会话')}</dt>
            <dd>
              <OpenSession
                session={session}
                open={() => {
                  if (!intent?.messageId) return go('sessions', session.id)
                  pin()
                  openMessage(session.id, intent.messageId)
                }}
              />
            </dd>
          </>
        )}
        <dt>{tr('用户意图')}</dt>
        <dd>
          <code>{intent?.type || String(t.input.intent || t.capabilityId)}</code>
        </dd>
        <dt>{tr('执行方式')}</dt>
        <dd>
          {cap?.kind === 'builtin'
            ? tr('内建服务')
            : cap?.kind === 'mcp'
              ? 'MCP'
              : cap?.kind === 'a2a'
                ? 'A2A ' + (cap.a2aVersion || '1.0')
                : cap?.method || tr('外部接口')}
        </dd>
        <dt>{tr('创建时间')}</dt>
        <dd>{format(t.createdAt)}</dd>
        <dt>{tr('执行次数')}</dt>
        <dd>
          {t.attempts} {tr('次')}
        </dd>
        {typeof t.approvedAt === 'number' && (
          <>
            <dt>{tr('审批时间')}</dt>
            <dd>{format(t.approvedAt)}</dd>
          </>
        )}
        {typeof t.dependsOn === 'string' && (
          <>
            <dt>{tr('前置任务')}</dt>
            <dd>
              <button className="op-link" onClick={() => go('executions', String(t.dependsOn))}>
                {t.dependsOn.slice(0, 8)}
                <ArrowUpRight size={13} />
              </button>
            </dd>
          </>
        )}
      </dl>
      <DetailHeading
        link={
          <button className="op-link" onClick={() => go('trace', t.id)}>
            {tr('查看链路')}
            <ArrowUpRight size={13} />
          </button>
        }
      >
        {tr('执行进度')}
      </DetailHeading>
      <div className="op-progress">
        {events
          .filter((e) => e.type.startsWith('execution.'))
          .map((e) => (
            <div key={e.id} className={tone(e)}>
              <i />
              {label(e, tr)}
              <time>{clock(e.time)}</time>
            </div>
          ))}
      </div>
      <DetailHeading>{tr('输入参数')}</DetailHeading>
      <Json value={t.input} />
      {t.result !== undefined && (
        <>
          <DetailHeading>{tr('返回结果')}</DetailHeading>
          <Json value={t.result} />
        </>
      )}
      {confirm && (
        <Modal title={tr(controls[confirm].label) + ' · ' + name} onClose={() => !busy && ask(undefined)}>
          <div className="form">
            {!busy && !permitted.includes(confirm) ? (
              <div className="op-warning" role="status">
                {tr('任务状态已变化，当前操作已失效。')} <Status value={t.status} />
              </div>
            ) : (
              <p>
                {t.sandbox
                  ? tr('此操作仅影响沙盒，不会调用外部服务或修改正式订单。')
                  : confirm === 'cancel'
                    ? tr('确认取消该任务？已提交给外部系统的操作需另行核实。')
                    : confirm === 'retry'
                      ? tr('将用原任务 ID 和参数重新提交，受审批策略约束。')
                      : cap?.kind === 'builtin'
                        ? tr('审批后将修改或读取本地服务数据，请先核对会话和输入。')
                        : tr('审批后将调用已配置的外部服务，请核对目标地址和输入。')}
              </p>
            )}
            <dl className="op-facts op-confirm">
              <dt>{tr('来源会话')}</dt>
              <dd>
                {session?.name && <strong>{session.name} · </strong>}
                <code>{t.sessionId}</code>
              </dd>
              {typeof t.input.orderId === 'string' && (
                <>
                  <dt>{tr('订单号')}</dt>
                  <dd>
                    <strong>{t.input.orderId}</strong>
                  </dd>
                </>
              )}
              {typeof t.input.text === 'string' && (
                <>
                  <dt>{tr('用户原话')}</dt>
                  <dd>{t.input.text}</dd>
                </>
              )}
              {connection && (
                <>
                  <dt>{tr('连接器')}</dt>
                  <dd>{connection.name}</dd>
                </>
              )}
              {(connection || cap?.url) && (
                <>
                  <dt>{tr('请求地址')}</dt>
                  <dd>
                    <code>
                      {cap?.method && cap.method + ' '}
                      {connection ? connection.url : cap?.url}
                    </code>
                  </dd>
                </>
              )}
              {connection && connection.kind === 'http' && (
                <>
                  <dt>{tr('相对路径')}</dt>
                  <dd>
                    <code>{cap?.url}</code>
                  </dd>
                </>
              )}
              {cap?.tool && (
                <>
                  <dt>{tr('工具名称')}</dt>
                  <dd>{cap.tool}</dd>
                </>
              )}
            </dl>
            <details
              className="op-confirm-input"
              open={
                cap?.kind !== 'builtin' ||
                Object.keys(t.input).some(
                  (key) => !['text', 'orderId', 'intent'].includes(key) || typeof t.input[key] !== 'string',
                )
              }
            >
              <summary>{tr('输入参数')}</summary>
              <Json
                value={{ task: t.id, session: t.sessionId, capability: t.capabilityId, input: t.input }}
              />
            </details>
            {error && (
              <p role="alert" className="op-error">
                {error}
              </p>
            )}
            <div className="foot">
              <button className="btn" disabled={busy} onClick={() => ask(undefined)}>
                {tr('返回')}
              </button>
              <button
                className={'btn ' + (confirm === 'cancel' ? 'danger' : 'primary')}
                disabled={busy || !permitted.includes(confirm)}
                onClick={() => act(confirm)}
              >
                {busy ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />}
                {tr('确认')}
                {tr(controls[confirm].label)}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </aside>
  )
}

function label(e: EventRecord, tr: ReturnType<typeof useT>) {
  return eventLabels[e.type] ? tr(eventLabels[e.type]) : e.type
}
function tone(e: EventRecord) {
  if (/failed|uncertain|error|unavailable/.test(e.type) || e.data.status === 'blocked' || e.data.error)
    return 'op-bad'
  if (/waiting|pause|cancel|interrupt/.test(e.type)) return 'op-warn'
  if (/intent|model/.test(e.type)) return 'op-info'
  return ''
}

function Trace(props: PageProps) {
  const tr = useT()
  const { state, go, sub } = props
  const { id, params, q, change } = useOpRoute(props)
  const task = state.tasks.find((t) => t.id === id)
  const direct = id && !task ? state.events.find((e) => e.id === id || e.traceId === id) : undefined
  const active = params.get('event') || (direct?.id === id ? id : '') || ''
  const taskId = task?.id
  const round = params.get('round') || (direct?.traceId === id ? id : '') || ''
  const [replay, open] = useState<{ session: Session; events: EventRecord[] }>()
  const [limit, more] = useState(150)
  const voice = sub === 'voice'
  const section = voice ? 'voice' : undefined
  const requested = params.get('direction')
  const direction = voice && (requested === 'inbound' || requested === 'outbound') ? requested : undefined
  const sessions = useMemo(
    () =>
      direction
        ? state.sessions.filter((s) => s.phone?.direction === direction)
        : voice
          ? state.sessions.filter((s) => ['voice', 'phone', 'avatar'].includes(s.channel))
          : state.sessions,
    [state.sessions, voice, direction],
  )
  const target = task?.sessionId || (direct ? direct.sessionId || 'workspace' : id)
  const session = target ? sessions.find((s) => s.id === target) : latestSession(sessions, state.events)
  useVisibleSession(props.visibleSession, session?.id)
  const chosen =
    target === 'workspace' && !voice ? 'workspace' : session?.id || (!target && !voice ? 'workspace' : '')
  const invalid = !!target && !chosen
  const timeline = useMemo(() => {
    const first = new Map<string, number>()
    return state.events
      .filter((e) => (e.sessionId || 'workspace') === chosen)
      .map((e) => {
        if (!first.has(e.traceId)) first.set(e.traceId, e.time)
        return { event: e, delta: e.time - first.get(e.traceId)! }
      })
  }, [state.events, chosen])
  const rounds = Array.from(new Set(timeline.map((x) => x.event.traceId))).reverse()
  const tabs = [
    { key: 'all', name: tr('全部事件') },
    { key: 'intent', name: tr('意图') },
    { key: 'model', name: tr('模型') },
    { key: 'execution', name: tr('执行') },
    { key: 'errors', name: tr('异常') },
  ]
  const tab = tabs.find((t) => t.key === params.get('stage'))?.key || (taskId ? 'execution' : 'all')
  const filters = { tab: section, direction, stage: tab, round }
  function filterCalls(value: string) {
    // Keep a selected call pinned when widening the filter. Otherwise pick a
    // matching call once, so subsequent traffic cannot move the reader.
    const matching = value ? state.sessions.filter((s) => s.phone?.direction === value) : []
    const chosenCall =
      session && (!value || session.phone?.direction === value)
        ? session
        : latestSession(matching, state.events)
    change(chosenCall?.id, { tab: section, direction: value }, '')
  }
  function update(add: Partial<typeof filters> & { event?: string }, text = q, replace = false) {
    change(taskId || chosen, { ...filters, ...add }, text, replace)
  }
  function reset() {
    change(invalid ? undefined : chosen, { tab: section }, '', true)
  }
  const base = timeline.filter(
    ({ event: e }) =>
      (!taskId || e.taskId === taskId) &&
      (!round || e.traceId === round) &&
      (!q ||
        includes(
          [
            e.type,
            label(e, tr),
            e.id,
            e.sessionId,
            e.traceId,
            e.taskId,
            e.intentId,
            JSON.stringify(e.data),
          ].join(' '),
          q,
        )),
  )
  const match = (e: EventRecord, filter: string) =>
    filter === 'all' || (filter === 'errors' ? tone(e) === 'op-bad' : e.type.startsWith(filter + '.'))
  const rows = base.filter(({ event: e }) => match(e, tab))
  const selected = active ? rows.find((r) => r.event.id === active) : rows.at(-1)
  const e = selected?.event
  const detail = new URLSearchParams()
  if (voice) detail.set('tab', 'voice')
  if (direction) detail.set('direction', direction)
  if (e) detail.set('event', e.id)
  // Ringing and an agent's opening are independent of customer turns.
  const phoneTraces = useMemo(
    () => (session?.phone ? sessionTraces(state, session) : undefined),
    [session, state.events, state.tasks],
  )
  const phoneTurn = e && phoneTraces?.find((group) => group.events.some((item) => item.id === e.id))?.turn
  const visibleCount = Math.max(limit, active && selected ? rows.length - rows.indexOf(selected) : 0)
  const visible = rows.slice(-visibleCount)
  const viewport = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useEffect(() => {
    more(150)
    follow.current = true
    open(undefined)
  }, [id, voice])
  useEffect(() => {
    if (active) revealRow(viewport.current)
    else if (viewport.current && follow.current) viewport.current.scrollTop = viewport.current.scrollHeight
  }, [chosen, active, visible.at(-1)?.event.id])
  function linked(page: 'executions' | 'sessions' | 'voice', key?: string) {
    if (e && !active) update({ event: e.id }, q, true)
    if (page === 'sessions' && session && e) {
      const turn = phoneTraces
        ? phoneTurn
        : sessionTraces(state, session).find((g) => g.events.some((ev) => ev.id === e.id))?.turn
      if (turn) return openMessage(session.id, turn.input.id)
    }
    go(page, key)
  }
  const isSession = chosen !== 'workspace' && session
  if (isSession && params.get('view') === 'apm') {
    return (
      <SessionApm
        key={chosen}
        session={isSession}
        state={state}
        go={go}
        params={params}
        sessions={sessions}
        voice={voice}
      />
    )
  }
  return (
    <div className="page op-page">
      <div className="page-head">
        <div>
          <h1>{voice ? tr('语音链路追踪') : tr('链路追踪')}</h1>
          <p>
            {voice
              ? tr('查看实时语音、电话仿真和数字人的交互事件。')
              : tr('按事件时间查看意图修订、策略命中、模型调用与执行结果。')}
          </p>
        </div>
        <div className="op-actions">
          {isSession && (
            <button
              className="btn"
              onClick={() =>
                change(chosen, { view: 'apm', tab: section, direction, node: active || undefined }, '')
              }
            >
              <Activity size={15} />
              {tr('会话 APM')}
            </button>
          )}
          <button
            className="btn"
            disabled={!rows.length}
            onClick={() =>
              download(
                rows.map((r) => r.event),
                'servicecat-' + chosen,
              )
            }
          >
            <Download size={15} />
            {tr('导出事件')}
          </button>
          <button
            className="btn primary"
            disabled={!isSession || (!timeline.length && !session?.messages.length)}
            onClick={() => {
              // A live trace can switch to another customer while playback is open.
              if (session) open({ session, events: timeline.map((t) => t.event) })
            }}
          >
            <History size={16} />
            {tr('会话回放')}
          </button>
        </div>
      </div>
      <div className="op-split">
        <section className="panel op-main">
          <div className={'op-tools' + (voice ? ' op-call-tools' : '')}>
            <select
              aria-label={tr('选择会话')}
              value={chosen}
              onChange={(e) => change(e.target.value, { tab: section, direction }, '')}
            >
              {invalid && (
                <option value="" disabled>
                  {tr('会话或链路已失效')}
                </option>
              )}
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.phone && phoneSummary(s, tr) + ' · '}
                  {s.name} · {s.id}
                  {s.demo ? tr('（示例）') : ''}
                </option>
              ))}
              {!voice && <option value="workspace">{tr('工作空间操作记录')}</option>}
              {voice && !sessions.length && !invalid && <option value="">{tr('暂无语音会话')}</option>}
            </select>
            {voice && (
              <select
                aria-label={tr('筛选通话方向')}
                value={direction ?? ''}
                onChange={(e) => filterCalls(e.target.value)}
              >
                <option value="">{tr('全部通话')}</option>
                <option value="inbound">{tr('电话呼入')}</option>
                <option value="outbound">{tr('电话呼出')}</option>
              </select>
            )}
            <SearchBox value={q} set={(text) => update({}, text, true)} placeholder={tr('事件、参数或 ID')} />
          </div>
          <div className="op-filters">
            <Tabs
              selected={tab}
              tabs={tabs.map((t) => ({ ...t, count: base.filter((r) => match(r.event, t.key)).length }))}
              onChange={(value) => update({ stage: value })}
            />
            {taskId ? (
              <button
                className="tag op-filter"
                aria-label={tr('移除任务筛选')}
                onClick={() => change(chosen, { ...filters, stage: 'all' })}
              >
                {taskId.slice(0, 8)}
                <X size={13} />
              </button>
            ) : (
              rounds.length > 1 && (
                <select
                  aria-label={tr('筛选链路 ID')}
                  value={round}
                  onChange={(e) => update({ round: e.target.value })}
                >
                  <option value="">{tr('全部链路')}</option>
                  {rounds.map((key) => (
                    <option value={key} key={key}>
                      {key.slice(0, 12)}
                    </option>
                  ))}
                </select>
              )
            )}
          </div>
          <div
            className="op-rows"
            ref={viewport}
            onScroll={(ev) => {
              const el = ev.currentTarget
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20
            }}
          >
            <div className="op-grid op-event op-labels">
              <span>{tr('事件时间')}</span>
              <span>{tr('事件名称')}</span>
              <span>{tr('阶段')}</span>
              <span>{tr('链路偏移')}</span>
            </div>
            {rows.length > visibleCount && (
              <button className="op-more" onClick={() => more(visibleCount + 150)}>
                {tr('加载更早事件 · 还有')} {rows.length - visibleCount} {tr('条')}
              </button>
            )}
            {visible.map(({ event: r, delta }) => (
              <button
                key={r.id}
                aria-pressed={r === e}
                className={'op-grid op-event op-selectable ' + tone(r)}
                onClick={() => {
                  update({ event: r.id })
                  if (matchMedia('(max-width: 880px)').matches)
                    requestAnimationFrame(() =>
                      document.querySelector('.op-detail')?.scrollIntoView({ block: 'start' }),
                    )
                }}
              >
                <time>{clock(r.time)}</time>
                <span className="op-marker">
                  <i />
                  <code className="ellipsis">{r.type}</code>
                </span>
                <span className="ellipsis">{label(r, tr) !== r.type ? label(r, tr) : tr('工作空间')}</span>
                <time>+{duration(delta)}</time>
              </button>
            ))}
            {!rows.length && (
              <div className="op-recover">
                <p>
                  {invalid
                    ? tr('未找到指定的会话或链路')
                    : direction && !sessions.length
                      ? tr('没有匹配的会话')
                      : timeline.length
                        ? tr('没有匹配的事件')
                        : tr('暂无事件记录')}
                </p>
                {(id || q || round || direction || tab !== 'all') && (
                  <button className="btn sm" onClick={reset}>
                    {invalid ? tr('返回链路列表') : tr('清除筛选')}
                  </button>
                )}
              </div>
            )}
          </div>
        </section>
        <aside className="panel op-detail">
          {e ? (
            <>
              <div className="between">
                <h2>{label(e, tr) === e.type ? tr('事件详情') : label(e, tr)}</h2>
                <span className="muted">v{e.version}</span>
              </div>
              <div className="op-id">
                <CopyKey value={e.type} />
                <CopyDetail path={'trace/' + chosen + '?' + detail} />
              </div>
              <dl className="op-facts">
                <dt>{tr('时间')}</dt>
                <dd>
                  {format(e.time)}.{String(e.time % 1000).padStart(3, '0')}
                </dd>
                <dt>{tr('链路偏移')}</dt>
                <dd>+{duration(selected.delta)}</dd>
                {typeof e.data.durationMs === 'number' && (
                  <>
                    <dt>{tr('耗时')}</dt>
                    <dd>{duration(e.data.durationMs)}</dd>
                  </>
                )}
                {isSession && (
                  <>
                    <dt>{tr('会话')}</dt>
                    <dd>
                      <OpenSession session={isSession} open={() => linked('sessions', isSession.id)} />
                    </dd>
                  </>
                )}
                {isSession && isSession.phone && (
                  <>
                    <dt>{tr('通话状态')}</dt>
                    <dd>{phoneSummary(isSession, tr)}</dd>
                    {isSession.phone.purpose && (
                      <>
                        <dt>{tr('呼出目的')}</dt>
                        <dd>{isSession.phone.purpose}</dd>
                      </>
                    )}
                    {isSession.phone.connectedAt !== undefined && isSession.phone.endedAt !== undefined && (
                      <>
                        <dt>{tr('通话时长')}</dt>
                        <dd>
                          {duration(Math.max(0, isSession.phone.endedAt - isSession.phone.connectedAt))}
                        </dd>
                      </>
                    )}
                  </>
                )}
                {e.agentId && (
                  <>
                    <dt>{tr('智能体')}</dt>
                    <dd>{state.agents.find((a) => a.id === e.agentId)?.name || e.agentId}</dd>
                  </>
                )}
                <dt>Trace ID</dt>
                <dd>
                  <CopyKey value={e.traceId} />
                </dd>
                <dt>{tr('事件 ID')}</dt>
                <dd>
                  <CopyKey value={e.id} />
                </dd>
                {e.intentId && (
                  <>
                    <dt>{tr('意图 ID')}</dt>
                    <dd>
                      <CopyKey value={e.intentId} />
                    </dd>
                  </>
                )}
                {e.taskId && (
                  <>
                    <dt>{tr('任务 ID')}</dt>
                    <dd>
                      <CopyKey value={e.taskId} />
                    </dd>
                  </>
                )}
              </dl>
              <DetailHeading
                link={
                  e.taskId && (
                    <button className="op-link" onClick={() => linked('executions', e.taskId)}>
                      {tr('查看任务')}
                      <ArrowUpRight size={13} />
                    </button>
                  )
                }
              >
                {tr('事件数据')}
              </DetailHeading>
              <Json value={e.data} />
              <div className="op-actions">
                {isSession && isSession.phone && isSession.status === 'active' && (
                  <button className="btn sm" onClick={() => linked('voice', isSession.id)}>
                    {tr('继续电话仿真')} <ArrowUpRight size={13} />
                  </button>
                )}
                {e.sessionId && (!session?.phone || phoneTurn) && (
                  <button
                    className="btn sm"
                    onClick={() => go('quality', phoneTurn?.input.id || e.traceId, 'metrics')}
                  >
                    {tr('查看轮次')}
                  </button>
                )}
                {e.sessionId && (
                  <button className="btn sm" onClick={() => go('quality', 'e:' + e.id, 'cases')}>
                    {tr('收录 Badcase')}
                  </button>
                )}
                {e.taskId && (
                  <button
                    className="btn sm"
                    onClick={() =>
                      change(
                        taskId ? chosen : e.taskId,
                        { tab: section, direction, stage: 'all', event: e.id },
                        '',
                      )
                    }
                  >
                    <ListFilter size={14} />
                    {taskId ? tr('清除任务筛选') : tr('仅看此任务')}
                  </button>
                )}
                <button
                  className="btn sm"
                  onClick={() =>
                    change(
                      chosen,
                      { tab: section, direction, stage: 'all', round: round ? '' : e.traceId, event: e.id },
                      '',
                    )
                  }
                >
                  <Activity size={14} />
                  {round ? tr('清除链路筛选') : tr('仅看此链路')}
                </button>
              </div>
            </>
          ) : active ? (
            <div className="op-recover" role="status">
              <p>{tr('事件已过期或不在当前筛选中')}</p>
              <button className="btn sm" onClick={reset}>
                {tr('查看可用事件')}
              </button>
            </div>
          ) : (
            <Empty>{tr('选择事件查看数据')}</Empty>
          )}
        </aside>
      </div>
      {replay && <Replay {...replay} close={() => open(undefined)} />}
    </div>
  )
}

function Replay({ session, events, close }: { session: Session; events: EventRecord[]; close: () => void }) {
  const tr = useT()
  const [sequence] = useState(() =>
    [
      ...session.messages.map((m) => ({
        id: m.id,
        at: m.createdAt,
        role: { user: session.name, assistant: tr('智能体'), operator: tr('人工客服'), system: tr('系统') }[
          m.role
        ],
        name: m.text || tr('附件'),
        data: undefined,
      })),
      ...events.map((e) => ({ id: e.id, at: e.time, role: label(e, tr), name: e.type, data: e.data })),
    ].sort((a, b) => a.at - b.at),
  )
  const [index, jump] = useState(0)
  const [playing, play] = useState(false)
  const [speed, setSpeed] = useState(1)
  const active = useRef<HTMLButtonElement>(null)
  const current = sequence[index]
  const finished = index === sequence.length - 1
  useEffect(() => {
    active.current?.scrollIntoView({ block: 'nearest' })
    if (!playing || finished) return
    const timer = setTimeout(() => jump((n) => n + 1), 950 / speed)
    return () => clearTimeout(timer)
  }, [playing, index, speed, finished])
  return (
    <Modal title={tr('会话回放 · ') + session.name} onClose={close} width={740}>
      <p className="muted">
        {phoneSummary(session, tr)} · {session.id} {tr('· 按步骤回放历史记录，不重新调用模型或接口。')}
      </p>
      <div className="op-replay">
        <div>
          {sequence.map((step, n) => (
            <button
              key={step.id}
              aria-pressed={index === n}
              ref={index === n ? active : null}
              onClick={() => {
                jump(n)
                play(false)
              }}
            >
              {step.data ? <Activity size={14} /> : <UserRound size={14} />}
              <span className="ellipsis">{step.role}</span>
              <time>{stamp(step.at, true)}</time>
            </button>
          ))}
        </div>
        <section>
          <time>{clock(current.at)}</time>
          <h2>{current.role}</h2>
          <p>{current.name}</p>
          {current.data && <Json value={current.data} />}
        </section>
      </div>
      <input
        aria-label={tr('回放进度')}
        className="op-scrubber"
        type="range"
        value={index}
        min={0}
        max={sequence.length - 1}
        onChange={(e) => {
          play(false)
          jump(Number(e.target.value))
        }}
      />
      <div className="between">
        <span className="muted">
          {index + 1} / {sequence.length}
        </span>
        <div className="row">
          <button
            className="icon-btn"
            aria-label={tr('上一步')}
            disabled={!index}
            onClick={() => {
              play(false)
              jump(index - 1)
            }}
          >
            <ChevronLeft size={18} />
          </button>
          <button
            className="btn primary"
            onClick={() => {
              if (finished) {
                jump(0)
                play(true)
              } else play(!playing)
            }}
          >
            {finished ? (
              <>
                <RotateCcw size={15} />
                {tr('重播')}
              </>
            ) : playing ? (
              <>
                <Pause size={15} />
                {tr('暂停')}
              </>
            ) : (
              <>
                <Play size={15} />
                {tr('播放')}
              </>
            )}
          </button>
          <button
            className="icon-btn"
            aria-label={tr('下一步')}
            disabled={finished}
            onClick={() => {
              play(false)
              jump(index + 1)
            }}
          >
            <ChevronRight size={18} />
          </button>
        </div>
        <select aria-label={tr('播放速度')} value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
          {[0.5, 1, 2, 4].map((s) => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </select>
      </div>
    </Modal>
  )
}

function mark(e: Evaluation) {
  return e.passed === undefined ? 'idle' : e.passed ? 'pass' : 'fail'
}

function Evaluations(props: PageProps) {
  const tr = useT()
  const { state, go } = props
  const all = state.evaluations
  const [tab, pick] = useSubTab(props, ['all', 'pass', 'fail', 'idle'])
  const [q, search] = useVisitState('evaluations.query', '')
  const [agent, choose] = useVisitState('evaluations.agent', '')
  function changeTab(key: string) {
    pick(key)
    seedVisitState('evaluations.query', q)
    seedVisitState('evaluations.agent', agent)
  }
  const [edit, show] = useState<Evaluation | undefined>(() => all.find((item) => item.id === props.id))
  const [remove, ask] = useState<Evaluation>()
  const directSandbox = props.sub === 'sandbox' && !props.id
  const [sandbox, showSandbox] = useState(directSandbox && all.length > 0)
  const [running, run] = useState(false)
  const [error, setError] = useState('')
  const names = new Map(state.agents.map((a) => [a.id, a.name]))
  const filtered = all.filter(
    (e) =>
      (!agent || e.agentId === agent) &&
      includes([names.get(e.agentId), e.text, e.expected, e.actual].join(' '), q),
  )
  const rows = filtered.filter((e) => tab === 'all' || mark(e) === tab)
  const pass = all.filter((e) => e.passed).length
  const tested = all.filter((e) => e.at).length
  const last = all.reduce((at, e) => Math.max(at, e.at || 0), 0)
  const tabs = [
    { key: 'all', name: tr('全部用例') },
    { key: 'fail', name: tr('未通过') },
    { key: 'pass', name: tr('已通过') },
    { key: 'idle', name: tr('未运行') },
  ].map((t) => ({ ...t, count: filtered.filter((e) => t.key === 'all' || mark(e) === t.key).length }))
  async function evaluate() {
    run(true)
    try {
      const result = await api<Evaluation[]>('/evaluations/run', {})
      const count = result.filter((e) => e.passed).length
      toast(tr('评估完成 · ') + count + ' / ' + result.length + tr(' 通过'), count !== result.length)
      pick(count === result.length ? 'all' : 'fail')
      search('')
      choose('')
    } catch (err) {
      failed(err)
    } finally {
      run(false)
    }
  }
  return (
    <div className="page op-page">
      <div className="page-head">
        <div>
          <h1>{tr('测试评估')}</h1>
          <p>{tr('用已保存的规则和流程回归意图路由。测试不会调用模型或执行外部操作。')}</p>
        </div>
        <div className="op-actions">
          <button className="btn" onClick={() => props.go('evaluations', undefined, 'evidence')}>
            {tr('分层评测')}
          </button>
          <button
            className="btn"
            onClick={() =>
              show({
                id: crypto.randomUUID(),
                text: '',
                expected: '',
                agentId: agent || state.agents.find((a) => a.enabled)?.id || '',
              })
            }
          >
            <Plus size={16} />
            {tr('新增用例')}
          </button>
          <button className="btn" disabled={running || !all.length} onClick={() => showSandbox(true)}>
            <FlaskConical size={15} />
            {tr('沙盒评估')}
          </button>
          <button className="btn primary" disabled={running || !all.length} onClick={evaluate}>
            {running ? <LoaderCircle className="spin" size={15} /> : <Play size={15} />}
            {tr('运行全部测试')}
          </button>
        </div>
      </div>
      <section className="panel op-main op-tests">
        <div className="op-summary">
          <div>
            <FlaskConical size={18} />
            <strong>{tr('回归结果')}</strong>
            <span className="muted">{last ? tr('上次运行于 ') + format(last) : tr('等待首次运行')}</span>
          </div>
          {tested > 0 && (
            <div>
              <strong>{((100 * pass) / tested).toFixed(1)}%</strong>
              <span className="muted">{tr('已测通过率')}</span>
            </div>
          )}
          <div className="op-strip">
            {all.map((e) => (
              <i key={e.id} title={e.text} className={mark(e)} />
            ))}
          </div>
          <div className="op-totals">
            <span>
              <CheckCircle2 size={15} />
              {tr('通过')} {pass}
            </span>
            <span>
              <XCircle size={15} />
              {tr('未通过')} {tested - pass}
            </span>
            <span>
              <CircleDashed size={15} />
              {tr('未运行')} {all.length - tested}
            </span>
          </div>
        </div>
        <div className="op-tools">
          <Tabs tabs={tabs} selected={tab} onChange={changeTab} />
          <SearchBox value={q} set={search} placeholder={tr('搜索语句或意图')} />
          <select value={agent} aria-label={tr('筛选智能体')} onChange={(e) => choose(e.target.value)}>
            <option value="">{tr('所有智能体')}</option>
            {state.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
        <div className="op-rows">
          <div className="op-grid op-example op-labels">
            <span>{tr('用户输入')}</span>
            <span>{tr('预期意图')}</span>
            <span>{tr('识别结果')}</span>
            <span>{tr('状态')}</span>
            <span>{tr('操作')}</span>
          </div>
          {rows.map((e) => (
            <div key={e.id} className="op-grid op-example">
              <button className="op-stack" onClick={() => show(e)}>
                <strong className="ellipsis" title={e.text}>
                  {e.text}
                </strong>
                <small>{names.get(e.agentId) || tr('智能体已移除')}</small>
              </button>
              <code className="ellipsis" title={e.expected}>
                {e.expected}
              </code>
              <code className="ellipsis" title={e.actual}>
                {e.actual || '–'}
              </code>
              <span className={'tag ' + (e.passed ? 'green' : e.passed === false ? 'red' : '')}>
                {e.passed ? tr('已通过') : e.passed === false ? tr('未通过') : tr('未运行')}
              </span>
              <div className="row">
                <button
                  className="icon-btn"
                  aria-label={tr('编辑 ') + e.text}
                  title={tr('编辑并试跑')}
                  onClick={() => show(e)}
                >
                  <Pencil size={15} />
                </button>
                <button
                  className="icon-btn"
                  aria-label={tr('删除 ') + e.text}
                  title={tr('删除')}
                  onClick={() => {
                    setError('')
                    ask(e)
                  }}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          ))}
          {!rows.length && (
            <Empty>
              {filtered.length || all.length
                ? tr('没有匹配的用例')
                : tr('添加一条用户输入和预期意图，开始测试。')}
            </Empty>
          )}
        </div>
        <footer className="between">
          <p className="muted">{tr('识别与预期一致且未被策略拦截时，用例通过。')}</p>
          <button className="op-link" onClick={() => go('deployment')}>
            {tr('版本发布')}
            <ArrowUpRight size={14} />
          </button>
        </footer>
      </section>
      {sandbox && (
        <SandboxEvaluationDialog
          state={state}
          close={() => (directSandbox ? navigateHash('evaluations', true) : showSandbox(false))}
        />
      )}
      {edit && (
        <EvaluationForm
          item={edit}
          state={state}
          close={() => {
            show(undefined)
            if (props.id && visit()?.previous?.endsWith('?tab=policy')) history.back()
            else if (props.id)
              navigateHash('evaluations' + (props.sub ? '?tab=' + encodeURIComponent(props.sub) : ''), true)
          }}
        />
      )}
      {remove && (
        <Modal title={tr('删除测试用例')} onClose={() => ask(undefined)}>
          <div className="form">
            <p className="op-break">
              {tr('确认删除「')}
              {remove.text}
              {tr('」及其上次运行结果？')}
            </p>
            {error && (
              <p className="op-error" role="alert">
                {error}
              </p>
            )}
            <div className="foot">
              <button className="btn" onClick={() => ask(undefined)}>
                {tr('返回')}
              </button>
              <button
                className="btn danger"
                onClick={async () => {
                  try {
                    await api('/evaluations/' + remove.id, undefined, 'DELETE')
                    ask(undefined)
                    toast(tr('已删除用例'))
                  } catch (err) {
                    setError(err instanceof Error ? err.message : tr('删除失败'))
                  }
                }}
              >
                {tr('确认删除')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}

function EvaluationForm({ item, state, close }: { item: Evaluation; state: State; close: () => void }) {
  const tr = useT()
  const [draft, update] = useState({ ...item })
  const [result, set] = useState<{ intent: Intent; intents: Intent[]; steps: string[] }>()
  const [busy, lock] = useState(false)
  const [error, setError] = useState('')
  const exists = state.evaluations.some((e) => e.id === draft.id)
  function patch(data: Partial<Evaluation>) {
    update({ ...draft, ...data })
    set(undefined)
    setError('')
  }
  async function submit(preview = false) {
    lock(true)
    setError('')
    try {
      const { id, text, expected, agentId } = draft
      if (preview) set(await api('/preview', { text: text.trim(), agentId }))
      else {
        await api('/evaluations', { id, text: text.trim(), expected, agentId })
        toast(tr('用例已保存，请运行全部测试更新回归结果'))
        close()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('保存失败'))
    } finally {
      lock(false)
    }
  }
  const { passed, actual } = routeResult(result?.intents ?? [], draft.expected)
  return (
    <Modal title={exists ? tr('编辑测试用例') : tr('新增测试用例')} onClose={() => !busy && close()}>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <label className="field">
          {tr('智能体')}
          <select required value={draft.agentId} onChange={(e) => patch({ agentId: e.target.value })}>
            <option value="">{tr('选择智能体')}</option>
            {state.agents.map((a) => (
              <option key={a.id} disabled={!a.enabled} value={a.id}>
                {a.name}
                {!a.enabled && tr('（未启用）')}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {tr('用户输入')}
          <textarea
            data-initial-focus
            rows={3}
            value={draft.text}
            required
            placeholder={tr('例如，帮我查一下昨天的订单')}
            onChange={(e) => patch({ text: e.target.value })}
          />
        </label>
        <IntentSequence
          value={draft.expected}
          rules={state.rules}
          change={(expected) => patch({ expected })}
        />
        {result && (
          <div className="op-trial" aria-live="polite">
            <div className="between">
              <code>{actual}</code>
              <span className={'tag ' + (passed ? 'green' : 'red')}>
                {passed ? tr('试跑通过') : tr('试跑未通过')}
              </span>
            </div>
            <p>{result.steps.join(' → ')}</p>
          </div>
        )}
        {error && (
          <p role="alert" className="op-error">
            {error}
          </p>
        )}
        <div className="foot">
          <button
            type="button"
            className="btn"
            disabled={busy || !draft.text.trim() || !draft.agentId || !validSequence(draft.expected)}
            onClick={() => submit(true)}
          >
            <Play size={15} />
            {tr('试跑')}
          </button>
          <button
            type="submit"
            className="btn primary"
            disabled={busy || !draft.text.trim() || !draft.agentId || !validSequence(draft.expected)}
          >
            {tr('保存用例')}
          </button>
        </div>
      </form>
    </Modal>
  )
}
