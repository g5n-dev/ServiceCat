import { ToolResult } from './ToolResult'
import { isReadTransport } from '../capabilityRules.ts'
import { ApprovalDag } from './ApprovalDag'
import { ExplorationCard, ExplorationSettings, explorationKey } from './Exploration'
import { useT } from './i18n'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Check,
  Download,
  FlaskConical,
  ListFilter,
  LoaderCircle,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
} from 'lucide-react'
import type { Task } from '../shared'
import { api, Empty, format, Json, Modal, stamp, Status, toast, type PageProps } from './ui'
import {
  SearchBox,
  Tabs,
  CopyKey,
  clock,
  download,
  DetailHeading,
  OpenSession,
  CopyDetail,
  revealRow,
  label,
  tone,
} from './OperationControls'
import { useOpRoute } from './operationRoute'

import { executionList } from './executionList'

export default function Executions(props: PageProps) {
  const tr = useT()
  const { state, go } = props
  const { id, params, q, change } = useOpRoute(props)
  const [settings, showSettings] = useState(false)
  const [explorationVersion, refreshExploration] = useState(0)
  const admin = props.user?.role === 'admin'
  const cap = params.get('cap') || ''
  const section = params.get('tab')
  const sessions = useMemo(() => new Map(state.sessions.map((s) => [s.id, s])), [state.sessions])
  const names = useMemo(() => new Map(state.capabilities.map((c) => [c.id, c.name])), [state.capabilities])
  const { tab, rows, tabs, capabilities } = useMemo(
    () => executionList(state.tasks, sessions, names, admin, { cap, query: q, section }),
    [state.tasks, sessions, names, admin, cap, q, section],
  )
  const filters = { tab: params.has('tab') ? tab : undefined, cap }
  const viewport = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (id) revealRow(viewport.current)
  }, [id])
  const reset = () => change(undefined, {}, '', true)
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
                {capabilities.map((id) => (
                  <option key={id} value={id}>
                    {names.get(id) || id}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <Tabs
            tabs={tabs.map((t) => ({ ...t, name: tr(t.name) }))}
            selected={tab}
            onChange={(next) => change(undefined, { tab: next, cap })}
          />
          {(q || cap || tab !== 'all') && (
            <div className="op-context">
              <span>
                {tr('匹配')} {rows.length} {tr('条记录')}
              </span>
              <button onClick={reset}>{tr('清除筛选')}</button>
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
            showTask={() => change(selected.id, {}, '', true)}
            next={rows.length ? () => select(rows[0]) : undefined}
          />
        ) : (
          <aside className="panel op-detail">
            {id ? (
              <div className="op-recover" role="status">
                <p>{tr('任务不存在或无法访问')}</p>
                <button className="btn sm" onClick={reset}>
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
    (t.status === 'running' && (cap?.kind === 'builtin' || (cap && isReadTransport(cap))))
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
              <OpenSession go={go} session={session} />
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
                : cap?.kind === 'sql'
                  ? tr('SQL 查询')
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
      {(t.resultDeferred === true || t.result !== undefined) && (
        <>
          <DetailHeading>{tr('返回结果')}</DetailHeading>
          {t.resultDeferred === true ? <ToolResult id={t.id} /> : <Json value={t.result} />}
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
              {cap?.kind === 'sql' && cap.source && (
                <>
                  <dt>{tr('SQL 数据源别名')}</dt>
                  <dd>{cap.source}</dd>
                  <dt>{tr('只读查询')}</dt>
                  <dd>
                    <code>{cap.query}</code>
                  </dd>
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
