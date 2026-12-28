import { ToolResult } from './ToolResult'
import { isReadTransport } from '../capabilityRules.ts'
import { ApprovalDag } from './ApprovalDag'
import { ExplorationCard, ExplorationSettings, explorationKey } from './Exploration'
import { useT, Language } from './i18n'
import { useEffect, useMemo, useRef, useState, useContext, useLayoutEffect } from 'react'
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
import { type Task } from '../shared'
import { api, Empty, format, Json, Modal, stamp, toast, type PageProps, ApiError } from './ui'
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
import { WithdrawalNotice, useReviewOrigin } from './WithdrawalNotice'
import { useQuoteReview, QuoteEvidence, FeeStatus } from './FeeQuote'
import {
  inquiryTaskLabel,
  inquiryName,
  OrderInquiry,
  InquiryReturn,
  inquiryVisit,
  type InquiryVisit,
} from './OrderInquiry'
import { orderFlowOutcome } from '../execution'
import { OrderFlowOutcome } from './OrderFlowOutcome'
import { ApprovalRequest } from './ApprovalRequest'
import { DecisionTimeline } from './DecisionTimeline'
import {
  approvalSource,
  approvalIssue,
  inquiryExport,
  requestSource,
  withdrawalEvidence,
  withdrawalSummary,
} from './requestEvidence'
import { OrderReconciliation, canReviewOrder } from './OrderReconciliation'
import { dashboardFilter, matchesSession, ranges, DashboardFilter } from './DashboardFilter'
import { openMessage, openApprovalMessage, seedVisitState } from './navigation'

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
  const scope = dashboardFilter()
  const cutoff = scope ? Date.now() - ranges[scope.range] : 0
  const { tab, rows, tabs, capabilities } = useMemo(
    () =>
      executionList(scope ? state.tasks.filter(inScope) : state.tasks, sessions, names, admin, {
        cap,
        query: q,
        section,
        label: (t) => inquiryTaskLabel(t, sessions.get(t.sessionId), tr),
      }),
    [state.tasks, sessions, names, admin, cap, q, section, scope, cutoff, tr],
  )
  const filters = { tab: params.has('tab') ? tab : undefined, cap }
  const viewport = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (id) revealRow(viewport.current)
  }, [id])
  function reset(target?: string) {
    seedVisitState('dashboard.filter', undefined)
    change(target, {}, '', true)
  }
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
  function exportTasks() {
    const records = rows.map((task) => {
      const session = sessions.get(task.sessionId)
      const origin = requestSource(task, session)
      const inquirySource = inquiryExport(task, session, state)
      const record = inquirySource ? { ...task, inquirySource } : task
      if (!origin?.prior.length) return record
      // Carry references only. A prior multi-order message may contain
      // customer information unrelated to this task.
      const [originalMessageId, ...supplementMessageIds] = origin.prior.map((item) => item.messageId)
      return {
        ...record,
        requestSource: {
          messageId: origin.current.messageId,
          originalMessageId,
          ...(supplementMessageIds.length && { supplementMessageIds }),
        },
      }
    })
    download(records, 'servicecat-tasks')
  }
  const inquiry = inquiryVisit(state, id)
  const selected = inquiry ? inquiry.task : id ? state.tasks.find((t) => t.id === id) : rows[0]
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
          <button className="btn" type="button" disabled={!rows.length} onClick={exportTasks}>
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
              const withdrawal = withdrawalSummary(t, s)
              return (
                <button
                  className="op-grid op-jobs op-selectable"
                  key={t.id}
                  aria-pressed={t === selected}
                  onClick={() => select(t)}
                >
                  <span className="op-stack">
                    <strong className="ellipsis">
                      {inquiryTaskLabel(t, s, tr) || names.get(t.capabilityId) || t.capabilityId}
                    </strong>
                    {(t.withdrawalChoice ||
                      t.withdrawalRequest ||
                      t.status === 'uncertain' ||
                      t.status === 'waiting_approval' ||
                      t.reconciliation) &&
                      typeof t.input.orderId === 'string' && (
                        <small className="ellipsis">{t.input.orderId}</small>
                      )}
                    {withdrawal && <small>{tr(withdrawal)}</small>}
                    <code className="ellipsis" title={t.id}>
                      {t.id}
                    </code>
                  </span>
                  <span className="op-stack">
                    <span className="ellipsis">{s?.name || tr('会话已移除')}</span>
                    <small className="op-session-id">
                      {t.sandbox ? tr('沙盒') + ' · ' : s?.demo ? tr('示例 · ') : ''}
                      {t.sessionId}
                    </small>
                  </span>
                  {admin && t.receipt ? (
                    <span className="op-stack">
                      <FeeStatus task={t} />
                      <small>{tr(t.receipt.review ? '端侧已执行' : '审核回执')}</small>
                    </span>
                  ) : (
                    <FeeStatus task={t} />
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
            inquiry={inquiry}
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
                <p>
                  {tr(
                    inquiry
                      ? 'quote' in inquiry
                        ? '报价关联已变化，请核对申请轮次。'
                        : 'fee' in inquiry
                          ? '原申请关联已变化，请核对费用澄清轮次。'
                          : '原操作关联已变化，请核对查询轮次。'
                      : '任务不存在或无法访问',
                  )}
                </p>
                {inquiry && <InquiryReturn visitInfo={inquiry} />}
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
  inquiry,
  explorationVersion,
  configure,
  pin,
  outside,
  showTask,
  next,
}: PageProps & {
  task: Task
  inquiry: InquiryVisit
  explorationVersion: number
  configure: () => void
  pin: () => void
  outside: boolean
  showTask: () => void
  next?: () => void
}) {
  const tr = useT()
  // Pin the version shown to the reviewer. A question that comes and goes
  // while a dialog is open must not silently reactivate the same decision.
  const session = state.sessions.find((s) => s.id === t.sessionId)
  const evidence = withdrawalEvidence(t, session)
  const human = !!t.withdrawalChoice?.human
  const version = t.withdrawalChoiceVersion ?? null
  const [review, setReview] = useState<{
    action: Control
    version: string | null
    question?: string
    answer?: string
    human: boolean
    previous?: string
    acknowledged: boolean
    conflict?: boolean
    resync?: boolean
  }>()
  const confirm = review?.action
  const ask = (action?: Control) =>
    setReview(
      action
        ? {
            action,
            version,
            question: evidence.current?.id,
            answer: evidence.answer?.id,
            human,
            previous: evidence.previous?.id,
            acknowledged: false,
          }
        : undefined,
    )
  const guarded = (action: Control) => action === 'approve' || action === 'retry' || action === 'resume'
  const choiceChanged = !!(
    review &&
    (guarded(review.action) || (review.action === 'cancel' && (human || review.human))) &&
    (review.conflict ||
      review.human !== human ||
      review.answer !== evidence.answer?.id ||
      review.previous !== evidence.previous?.id ||
      review.version !== version ||
      review.question !== evidence.current?.id)
  )
  const needsCheck = !!(confirm && guarded(confirm) && t.withdrawalChoice)
  const stale = choiceChanged || (needsCheck && (!review?.acknowledged || !!evidence.issue))
  const language = useContext(Language)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const intent = session?.intents.find((i) => i.id === t.intentId)
  const quote = useQuoteReview(
    t,
    session,
    user?.role === 'admin' ? intent : undefined,
    state,
    confirm === 'approve',
  )
  const { source, unverified } = useMemo(
    () => approvalSource(t, session, state.tasks),
    [t, session, state.tasks],
  )
  const flow = orderFlowOutcome(state.tasks, t.intentId, t.sessionId)
  const stopped = flow?.cancelled.some((job) => job.id === t.id)
  const cap = state.capabilities.find((c) => c.id === t.capabilityId)
  const connection = cap?.connectionId && state.connections?.find((c) => c.id === cap.connectionId)
  const events = state.events.filter((e) => e.taskId === t.id)
  const subject = intent && t.capabilityId === 'order.query' && inquiryName(intent)
  const name = subject ? tr(subject) : cap?.name || t.capabilityId
  const permitted: Control[] = []
  const issue =
    approvalIssue(state, session, t) ||
    quote.issue ||
    (unverified && t.status === 'waiting_approval' ? '追问依据已变化，请核对前文或取消任务。' : undefined)
  const blocked = issue && tr(issue)
  if (t.status === 'waiting_approval' && !blocked) permitted.push('approve')
  if (t.status === 'queued') permitted.push('pause')
  if (t.status === 'paused') permitted.push('resume')
  if (t.status === 'failed' && t.safe && !t.reconciliation && !t.withdrawalRequest) permitted.push('retry')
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
  const detail = useRef<HTMLElement>(null)
  const locateReview = useReviewOrigin(t, pin, detail)
  const dismiss = useRef<HTMLButtonElement>(null)
  const restoring = useRef(false)
  // A live verdict can disable the focused confirmation or remove Retry.
  // Keep keyboard focus inside the modal, away from any newly enabled write.
  useLayoutEffect(() => {
    if (!confirm || busy || (!decision && !choiceChanged)) return
    restoring.current = true
    const frame = requestAnimationFrame(() => {
      const back = dismiss.current
      const dialog = back?.closest('dialog')
      if (!dialog?.open || !back) return
      const active = document.activeElement
      if (
        active === document.body ||
        active === dialog ||
        (dialog.contains(active) && active?.matches(':disabled'))
      )
        back.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [confirm, decision, busy, blocked, t.status, choiceChanged])
  // When the opener is disabled during revalidation or no longer available,
  // announce this task's approval panel.
  useLayoutEffect(() => {
    if (confirm || !restoring.current) return
    const frame = requestAnimationFrame(() => {
      restoring.current = false
      const panel = detail.current?.querySelector<HTMLElement>('.ad-preview')
      if (!panel) return
      const active = document.activeElement
      if (
        active !== document.body &&
        !(
          panel.contains(active) &&
          active?.matches('.ad-branch') &&
          (active.matches(':disabled') || t.status !== 'waiting_approval')
        )
      )
        return
      panel.focus({ preventScroll: true })
      panel.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [confirm, t.status])
  // Complete a server-guided 409 resync only after the live task state has
  // reached the returned version and there is a live decision/issue to check.
  // If the question was withdrawn, keep the old approval locked until reopen.
  // Update the complete evidence snapshot, not just the token.
  useEffect(() => {
    if (!review?.resync || review.version !== version || !needsCheck) return
    setReview((current) =>
      current?.resync && current.version === version
        ? {
            ...current,
            question: evidence.current?.id,
            answer: evidence.answer?.id,
            previous: evidence.previous?.id,
            human,
            conflict: false,
            resync: undefined,
          }
        : current,
    )
  }, [
    review?.resync,
    review?.version,
    version,
    needsCheck,
    human,
    evidence.current?.id,
    evidence.answer?.id,
    evidence.previous?.id,
  ])
  async function act(action: Control) {
    if (busy || !permitted.includes(action) || (confirm === action && stale)) return
    pin()
    setError('')
    setBusy(true)
    try {
      const track = guarded(action) || (action === 'cancel' && review?.human && review.version)
      const payload = track ? { withdrawalChoiceId: review ? review.version : version } : {}
      await api('/tasks/' + t.id + '/' + action, payload)
      ask(undefined)
      if (action === 'approve') toast(tr('已记录批准决定'))
      else toast(tr('操作已提交'), 'info')
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 409 &&
        (guarded(action) || (action === 'cancel' && review?.human))
      )
        setReview((r) => {
          if (!r) return r
          const resynced = err.errorCode?.startsWith('withdrawal_') && typeof err.currentVersion === 'string'
          return {
            ...r,
            ...(resynced && { version: err.currentVersion, acknowledged: false, resync: true }),
            // Every 409 remains locked while a guided resync is pending.
            conflict: true,
          }
        })
      setError(err instanceof Error ? tr(err.message) : tr('操作失败'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <aside className="panel op-detail" ref={detail}>
      <div className="between">
        <h2 className="ellipsis">
          {t.sandbox && tr('沙盒') + ' · '}
          {name}
        </h2>
        <FeeStatus task={t} issue={quote.authorization} />
      </div>
      <div className="op-id">
        <CopyKey value={t.id} />
        <CopyDetail path={'executions/' + t.id} />
      </div>
      {inquiry && <InquiryReturn visitInfo={inquiry} />}
      {outside && (
        <div className="op-outside" role="status">
          {tr('当前任务不在筛选结果中')}
          <div className="op-actions">
            <button onClick={showTask}>{tr('定位当前任务')}</button>
            {next && <button onClick={next}>{tr('查看下一项')}</button>}
          </div>
        </div>
      )}
      {subject && intent && session && (
        <OrderInquiry
          read={t}
          intent={intent}
          session={session}
          state={state}
          open={(id) => go('executions', id)}
        />
      )}
      <OrderFlowOutcome flow={flow} current={t} open={(id) => go('executions', id)} />
      <WithdrawalNotice task={t} session={session} open={locateReview} />
      <OrderReconciliation
        task={t}
        session={session}
        source={source}
        admin={user?.role === 'admin'}
        pin={pin}
        locate={locateReview}
      />
      {decision && (
        <ApprovalDag
          locateWithdrawal={locateReview}
          quote={quote}
          source={source}
          approvalBlocked={blocked}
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
                  if (k === 'pause' || (k === 'resume' && !t.withdrawalChoice)) void act(k)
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
      {t.status === 'uncertain' && !canReviewOrder(t) && (
        <p className="op-warning">{tr('结果未确认，请在业务系统中核实。为避免重复执行，已禁止直接重试。')}</p>
      )}
      {t.error && !stopped && !canReviewOrder(t) && !t.reconciliation && (
        <p className="op-error">{tr(t.error)}</p>
      )}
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
                messageId={source?.current.messageId}
                session={session}
                open={() => {
                  if (!source) return go('sessions', session.id)
                  pin()
                  if (decision) openApprovalMessage(t, source.current.messageId)
                  else openMessage(session.id, source.current.messageId)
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
      <DecisionTimeline task={t} enabled={user?.role === 'admin' || user?.role === 'operator'} />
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
            {!t.withdrawalRequest && <WithdrawalNotice task={t} session={session} />}
            {review?.conflict ? null : choiceChanged && !t.withdrawalRequest && !busy ? (
              <div className="op-warning" role="alert">
                {tr(
                  human || review?.human
                    ? '客户消息已变化，本次确认已失效。请返回任务重新核对。'
                    : '撤回澄清已变化，本次确认已失效。请返回任务重新核对。',
                )}
              </div>
            ) : !busy && !permitted.includes(confirm) && t.withdrawalRequest && !t.sandbox && !t.receipt ? (
              <WithdrawalNotice task={t} inactive />
            ) : !busy && !permitted.includes(confirm) ? (
              <div className="op-warning" role="status">
                {confirm === 'approve' && blocked
                  ? blocked
                  : intent?.feeQuote && t.status === 'cancelled' && !t.receipt && t.attempts === 0
                    ? tr('此任务已取消，未执行。')
                    : tr('任务状态已变化，当前操作已失效。')}{' '}
                <FeeStatus task={t} issue={quote.authorization} />
              </div>
            ) : (
              <p>
                {t.sandbox
                  ? tr('此操作仅影响沙盒，不会调用外部服务或修改正式订单。')
                  : confirm === 'cancel'
                    ? tr(
                        quote.authorization === 'blockedRefund'
                          ? '确认取消这条退款待办？本次不会执行退款。'
                          : '确认取消该任务？已提交给外部系统的操作需另行核实。',
                      )
                    : confirm === 'resume'
                      ? tr('恢复后将按原计划继续处理任务。请先核对会话和输入。')
                      : confirm === 'retry'
                        ? tr('将用原任务 ID 和参数重新提交，受审批策略约束。')
                        : source?.lookupQuery && cap?.kind === 'builtin'
                          ? tr('本步骤检索知识库。请对照客户原话，核实检索问题及适用范围。')
                          : subject
                            ? tr('仅查询本次会话中的操作记录，不会修改订单。')
                            : cap?.kind === 'builtin'
                              ? tr('审批后将修改或读取本地服务数据，请先核对会话和输入。')
                              : tr('审批后将调用已配置的外部服务，请核对目标地址和输入。')}
              </p>
            )}
            {confirm === 'cancel' &&
              quote.authorization &&
              quote.authorization !== 'blockedRefund' &&
              quote.issue && (
                <div className="op-warning" role="status">
                  {tr(quote.issue)}
                </div>
              )}
            <dl className="op-facts op-confirm">
              <dt>{tr('来源会话')}</dt>
              <dd>
                {session?.name && <strong>{session.name} · </strong>}
                <code>{t.sessionId}</code>
              </dd>
              {!unverified && <ApprovalRequest task={t} source={source} />}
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
            {confirm !== 'cancel' && <QuoteEvidence proof={quote.proof} retry={quote.retry} />}
            <details
              className="op-confirm-input"
              open={
                permitted.includes(confirm) &&
                (cap?.kind !== 'builtin' ||
                  Object.keys(t.input).some(
                    (key) => !['text', 'orderId', 'intent'].includes(key) || typeof t.input[key] !== 'string',
                  ))
              }
            >
              <summary>{tr('输入参数')}</summary>
              <Json
                value={{ task: t.id, session: t.sessionId, capability: t.capabilityId, input: t.input }}
              />
            </details>
            {needsCheck && !evidence.issue && !choiceChanged && permitted.includes(confirm) && (
              <label className="op-choice-check">
                <input
                  type="checkbox"
                  checked={!!review?.acknowledged}
                  disabled={busy}
                  onChange={(e) => {
                    const acknowledged = e.currentTarget.checked
                    setReview((r) => r && { ...r, acknowledged })
                  }}
                />
                {tr('我已核对客户意图和订单号，仍要继续办理。')}
              </label>
            )}
            {error && (
              <p role="alert" className="op-error">
                {error}
              </p>
            )}
            <div className="foot">
              <button ref={dismiss} className="btn" disabled={busy} onClick={() => ask(undefined)}>
                {tr(language === 'en' ? '返回上一页' : '返回')}
              </button>
              <button
                className={'btn ' + (confirm === 'cancel' ? 'danger' : 'primary')}
                disabled={busy || !permitted.includes(confirm) || stale}
                onClick={() => act(confirm)}
              >
                {busy ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />}
                {tr('确认' + controls[confirm].label)}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </aside>
  )
}
