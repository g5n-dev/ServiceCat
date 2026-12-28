import { ShareBar } from './ShareBar'
import { ButtonGroup } from './ButtonGroup'
import { StreamingText } from './streamingTokens'
import { BranchButton } from './BranchButton'
import { branchIndex } from './branchIndex'
import { useLiveTail, useLiveSignal } from './useLiveMotion'
import { handlesPolicy } from './BriefFields'
import { NewSession } from './NewSession'
import { ToolResult } from './ToolResult'
import { PreparationLog } from './TurnTools'
import { beforeExecution, WithdrawalNotice } from './WithdrawalNotice'
import { relatedWithdrawal, retainedEvidence, withdrawalSummary } from './requestEvidence'
import {
  FeeStatus,
  feeAuthorization,
  feeLabel,
  feeNotice,
  useChatQuotes,
  ChatQuotes,
  fromQuote,
  openChatQuote,
} from './FeeQuote'
import { FeeClarification, useFeeLinks } from './FeeClarification'
import { useLookupHistory } from './lookupHistory'
import { KnowledgeCitation } from './KnowledgeCitation'
import { orderFlowOutcome } from '../execution'
import { inquiryTaskLabel, OrderInquiry, InquiryStatus } from './OrderInquiry'
import { OrderFlowOutcome } from './OrderFlowOutcome'
import { buildTurns, type Turn } from '../turns'
import { SessionPicker } from './SessionPicker'
import { TopicDiagnosis } from './TopicControl'
import { useWaitingReply } from './delivery'
import { postWithDeadline, useDelivery } from './delivery'
import {
  currentDraft,
  fromApproval,
  useVisitState,
  useVisibleSession,
  visit,
  navigateHash,
} from './navigation'
import { useT } from './i18n'
import { IntentMeteors, EffectSwitch, useIntentEffect } from './IntentMeteors'
import { ResultCard } from './ResultCard'
import { encodeFiles } from './Attachments'
import { SessionComposer } from './SessionComposer'
import { Divider } from './SessionDivider'
import { SessionInbox, useInbox } from './SessionInbox'
import { getSessionMemory, draftKey, threadKey, type SessionMemory } from './sessionMemory'
import {
  lazy,
  Suspense,
  useId,
  useSyncExternalStore,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { InterruptedReply } from './InterruptedReply'
import { phoneStatus, phoneSummary, waitingForCall } from './phoneView'
import { eventLabels } from './eventLabels'
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  AudioLines,
  Ban,
  Box,
  Check,
  ChevronRight,
  ClipboardList,
  Columns2,
  Ellipsis,
  ExternalLink,
  Headset,
  MessageCircle,
  MessageSquareText,
  PanelRight,
  ArrowDown,
  Pause,
  Phone,
  Play,
  Radio,
  ShieldCheck,
  Sparkles,
  Square,
  Target,
  UserRoundCheck,
  Workflow,
  Wrench,
  X,
  Zap,
} from 'lucide-react'
import type { EventRecord, Session } from '../shared'
import {
  action,
  Avatar,
  ChannelIcon,
  channels,
  Empty,
  format,
  failed,
  Json,
  Modal,
  stamp,
  statuses,
  tenantPrefix,
  type PageProps,
} from './ui'
import './sessions.css'
import './sessionBranches.css'

const PolicyCandidate = lazy(() => import('./PolicyCandidate'))
export function EventDetails({ event, onClose }: { event: EventRecord; onClose: () => void }) {
  const tr = useT()
  return (
    <Modal title={tr('事件详情')} onClose={onClose} width={570}>
      <div className="form">
        <div className="between">
          <code>{event.type}</code>
          <span className="muted">{format(event.time)}</span>
        </div>
        <Json value={event} />
      </div>
    </Modal>
  )
}
const stages: Record<string, [string, typeof Activity, string]> = {
  'session.started': ['建立会话', Radio, 'blue'],
  'message.received': ['收到消息', MessageSquareText, 'blue'],
  'asr.partial.received': ['语音片段', AudioLines, 'blue'],
  'intent.hypothesis.updated': ['意图预测', Sparkles, 'violet'],
  'intent.recognized': ['意图识别', Target, 'violet'],
  'policy.evaluated': ['策略校验', ShieldCheck, 'accent'],
  'capability.matched': ['能力匹配', Box, 'orange'],
  'execution.dispatched': ['发起调用', Zap, 'blue'],
  'execution.completed': ['执行成功', Check, 'accent'],
  'execution.waiting_approval': ['等待审批', ClipboardList, 'orange'],
  'execution.approval_invalidated': ['原审批已失效', ClipboardList, 'orange'],
  'execution.uncertain': ['待核实结果', ClipboardList, 'orange'],
  'execution.reconciled': ['已人工核实', Check, 'accent'],
  'execution.failed': ['执行失败', Ban, 'red'],
  'model.started': ['模型调用', Sparkles, 'violet'],
  'model.completed': ['模型生成', Sparkles, 'violet'],
  'response.generated': ['生成回复', MessageCircle, 'accent'],
  'runtime.interrupted': ['中断生成', Square, 'red'],
}
// undefined follows the live session. null means the requested message has no
// retained turn, so its inspector must not borrow the latest customer's intent.
type Inspection = { session: Session; focus?: Turn | null } & Pick<PageProps, 'state' | 'go'>
export function Timeline({ state, session, go, focus }: Inspection) {
  const tr = useT()
  const [detail, set] = useState<EventRecord>()
  const events = focus === undefined ? state.events.filter((e) => e.sessionId === session.id) : []
  const latest = events.at(-1)?.traceId
  const current = focus === undefined ? events.filter((e) => e.traceId === latest) : (focus?.events ?? [])
  const path = 'trace/' + encodeURIComponent(session.id)
  function openEvents() {
    const event = focus?.events.at(-1)
    if (!event) return go('trace', session.id)
    navigateHash(path + '?event=' + encodeURIComponent(event.id))
  }
  const start = current[0]?.time || 0
  return (
    <section className="mini-trace">
      <div className="between">
        <h3>
          <Activity size={17} /> {tr('执行链路')}
        </h3>
        <button
          className="subtle-link"
          aria-label={tr('会话 APM')}
          disabled={focus === null}
          onClick={() =>
            navigateHash(path + '?view=apm' + (focus ? '&turn=' + encodeURIComponent(focus.input.id) : ''))
          }
        >
          APM
        </button>
        <button
          className="subtle-link"
          disabled={focus !== undefined && !current.length}
          onClick={openEvents}
        >
          {tr('查看全部')} <ArrowUpRight size={14} />
        </button>
      </div>
      {current.slice(-9).map((e) => {
        const [name, Icon, color] =
          stages[e.type] ||
          (e.type.startsWith('phone.') && eventLabels[e.type]
            ? ([eventLabels[e.type], Phone, 'accent'] as const)
            : (['状态更新', Activity, 'muted'] as const))
        return (
          <button className="stage" key={e.id} onClick={() => set(e)}>
            <span className="ico" style={{ color: 'var(--' + color + ')' }}>
              <Icon size={14} />
            </span>
            <span>
              <strong>{tr(name)}</strong>
              <code className="ellipsis">{e.type}</code>
            </span>
            <time>{e.time - start} ms</time>
          </button>
        )
      })}
      {!current.length && <Empty>{tr(focus === undefined ? '等待交互事件' : '没有关联的轮次事件')}</Empty>}
      {detail && <EventDetails event={detail} onClose={() => set(undefined)} />}
    </section>
  )
}
export function IntentInfo({ session, state, go, focus }: Inspection) {
  const tr = useT()
  const [selected, choose] = useState(() => (focus && currentDraft<string>('inspector.inquiry')) || '')
  const last =
    focus === undefined
      ? session.intents.findLast((i) => i.status !== 'cancelled' || !!i.messageId)
      : undefined
  const group =
    focus?.intents ?? (last?.messageId ? session.intents.filter((i) => i.messageId === last.messageId) : [])
  const current = group.find((i) => i.id === selected) || group[0] || last
  const review = new Set(
    state.tasks.filter((t) => t.sessionId === session.id && t.status === 'uncertain').map((t) => t.intentId),
  )
  const rate = Math.round((current?.confidence || 0) * 100)
  const [expanded, expand] = useState(false)
  return (
    <section className="intent">
      <div className="between">
        <h3>
          <Target size={17} />{' '}
          {focus ? tr('第 {n} 轮意图').replace('{n}', String(focus.ordinal)) : tr('当前意图')}
        </h3>
        {current && (
          <InquiryStatus intent={current} fallback={review.has(current.id) ? 'uncertain' : current.status} />
        )}
      </div>
      {session.intents.at(-1)?.preloads && <PreparationLog {...session.intents.at(-1)!.preloads!} />}
      {current ? (
        <>
          {group.length > 1 && (
            <div className="intent-list">
              {group.map((intent, index) => (
                <button
                  key={intent.id}
                  aria-pressed={intent.id === current.id}
                  onClick={() => choose(intent.id)}
                >
                  <b>{intent.rank || index + 1}</b>
                  <span className="ellipsis">
                    {intent.parentIntentId ? '↳ ' : ''}
                    {state.rules.find((r) => r.type === intent.type)?.name || intent.type}
                  </span>
                  <InquiryStatus
                    intent={intent}
                    fallback={review.has(intent.id) ? 'uncertain' : intent.status}
                  />
                </button>
              ))}
              <button onClick={() => go('quality', current.messageId, 'metrics')}>
                {tr('查看轮次')}
                <ChevronRight size={13} />
              </button>
            </div>
          )}
          <button className="intent-title" onClick={() => expand(true)}>
            {state.rules.find((r) => r.type === current.type)?.name || tr('未知意图')}{' '}
            <code>{current.type}</code>
            <ChevronRight size={14} />
          </button>
          <div className="between metric">
            <span title={tr('由匹配规则与订单信息计算')}>{tr('置信度')}</span>
            <b>{rate}%</b>
          </div>
          <ShareBar className="confidence" value={rate} total={100} />
          <OrderInquiry
            session={session}
            intent={current}
            state={state}
            open={(id) => go('executions', id)}
          />
          <OrderFlowOutcome
            flow={orderFlowOutcome(state.tasks, current.id, session.id)}
            open={(id) => go('executions', id)}
          />
          <TopicDiagnosis live={focus === undefined} intent={current} rules={state.rules} />
          {Object.entries(current.entities).length > 0 && (
            <div className="parameters">
              <p>{tr('识别参数')}</p>
              {Object.entries(current.entities).map(([k, v]) => (
                <span key={k}>
                  <span>
                    {{
                      orderId: tr('订单号'),
                      address: tr('地址'),
                      order_time: tr('时间'),
                      shipping_status: tr('发货状态'),
                    }[k] || k}
                  </span>
                  <code>{v}</code>
                </span>
              ))}
            </div>
          )}
          {current.reason && <p className="reason">{tr(current.reason)}</p>}
          {expanded && (
            <Modal title={tr('意图详情')} onClose={() => expand(false)}>
              <Json value={current} />
            </Modal>
          )}
        </>
      ) : (
        <Empty>{tr(focus === undefined ? '等待客户输入' : '没有关联的意图记录')}</Empty>
      )}
    </section>
  )
}
function Inspector({
  session: s,
  state,
  go,
  memory,
  focus,
  messageId,
  user,
  onBranch,
}: Inspection & { session: Session; memory: SessionMemory; onBranch: (id: string) => void } & PageProps) {
  const tr = useT()
  const policyAccess = handlesPolicy(user)
  const [tab, select] = useVisitState(
    messageId ? 'inspector.focus.tab' : 'inspector.tab',
    messageId || (!policyAccess && memory.inspectorTab === 2) ? 0 : memory.inspectorTab,
  )
  const panel = useRef<HTMLDivElement>(null)
  const key = threadKey(s) + ':inspector:' + tab + (messageId ? ':' + messageId : '')
  useLayoutEffect(() => {
    if (panel.current) panel.current.scrollTop = memory.positions.get(key) || 0
    if (!messageId) memory.inspectorTab = tab
  }, [key, memory, tab, messageId])
  const a = state.agents.find((a) => a.id === s.agentId)
  const model = state.models.find((m) => (a?.modelId ? m.id === a.modelId : m.active && m.kind === 'chat'))
  const jobs = state.tasks.filter((t) => t.sessionId === s.id)
  const review = new Set(jobs.filter((t) => t.status === 'uncertain').map((t) => t.intentId))
  return (
    <>
      <ButtonGroup variant="underline" className={policyAccess ? 'ins-tabs sb-tabs' : 'ins-tabs'}>
        {[tr('运行状态'), tr('会话信息'), ...(policyAccess ? [tr('候选策略')] : [])].map((name, i) => (
          <button
            key={i}
            aria-pressed={i === tab}
            onClick={() => select(i)}
            className={i === tab ? 'chosen' : ''}
          >
            {name}
          </button>
        ))}
      </ButtonGroup>
      <div
        className="ins-scroll"
        ref={panel}
        onScroll={(e) => memory.positions.set(key, e.currentTarget.scrollTop)}
      >
        {tab === 2 && policyAccess ? (
          <Suspense fallback={<p>{tr('正在加载')}</p>}>
            <PolicyCandidate key={s.id} state={state} session={s} onBranch={onBranch} />
          </Suspense>
        ) : tab === 0 ? (
          <>
            <IntentInfo session={s} state={state} go={go} focus={focus} />
            <Timeline state={state} session={s} go={go} focus={focus} />
          </>
        ) : (
          <>
            <section>
              <h3>
                <Headset size={16} /> {tr('接待详情')}
              </h3>
              {Object.entries({
                客户: s.name,
                会话编号: s.id,
                接入渠道: tr(channels[s.channel]),
                ...(s.phone && { 通话状态: phoneSummary(s, tr) }),
                ...(s.phone?.purpose && { 呼出目的: s.phone.purpose }),
                ...(s.phone?.connectedAt && { 接通时间: format(s.phone.connectedAt) }),
                创建时间: format(s.createdAt),
                ...(!waitingForCall(s) && { 接待方式: tr(statuses[s.status]) }),
                智能体: a?.name,
                配置模型: model?.model || tr('本地规则'),
                数据来源: s.demo
                  ? tr('示例会话')
                  : s.simulation?.sandbox
                    ? tr('沙盒')
                    : s.simulation
                      ? tr('仿真会话')
                      : tr('本地工作空间'),
              }).map(([k, v]) => (
                <div className="kv" key={k}>
                  <span>{tr(k)}</span>
                  {v}
                </div>
              ))}
              <button className="btn sm" onClick={() => go('agents', s.agentId)}>
                {tr('查看智能体')} <ArrowUpRight size={13} />
              </button>
            </section>
            <section>
              <h3>
                <Workflow size={16} /> {tr('意图历史')}
              </h3>
              {[...s.intents].reverse().map((i) => (
                <div key={i.id} className="kv">
                  <code>{i.type}</code>
                  <InquiryStatus intent={i} fallback={review.has(i.id) ? 'uncertain' : i.status} />
                </div>
              ))}
              {!s.intents.length && <Empty>{tr('暂无记录')}</Empty>}
            </section>
            <section>
              <h3>
                <ClipboardList size={16} /> {tr('关联任务')}
              </h3>
              {jobs.map((job) => (
                <button className="kv" key={job.id} onClick={() => go('executions', job.id)}>
                  {inquiryTaskLabel(job, s, tr) ||
                    state.capabilities.find((c) => c.id === job.capabilityId)?.name}
                  <FeeStatus task={job} />
                </button>
              ))}
              {!jobs.length && <Empty>{tr('暂无任务')}</Empty>}
            </section>
          </>
        )}
      </div>
    </>
  )
}
function Conversation({
  s,
  focus,
  props,
  toggle,
  back,
  memory,
  compare,
}: {
  compare: () => void
  focus?: Turn | null
  memory: SessionMemory
  s: Session
  props: PageProps
  toggle: () => void
  back: () => void
}) {
  const tr = useT()
  const { state, go } = props
  const effects = useIntentEffect(props.user?.id)
  const [menu, show] = useState('')
  const deliver = useDelivery(state.sessions)
  const forks = useMemo(() => branchIndex(state.sessions), [state.sessions]).get(s.id)
  const key = draftKey(s)
  const messageId = props.messageId
  const position = threadKey(s) + (messageId ? ':' + messageId : '')
  const target = useRef<HTMLDivElement>(null)
  useSyncExternalStore(memory.subscribe, memory.snapshot)
  const entry = memory.drafts.get(key)
  const [viewId, view] = useState<string>()
  const [ending, askEnd] = useState(false)
  const [changing, statusPending] = useState('')
  // A search hit stays pinned until the user explicitly resumes, even if
  // it was the final message and positioning caused no scroll event.
  const [pausedAt, pauseAt] = useState(
    messageId || memory.positions.has(position) ? s.messages.length : undefined,
  )
  const away = pausedAt !== undefined
  const unread = away ? Math.max(0, s.messages.length - pausedAt) : 0
  const body = useLiveTail(s.id, s.messages, !away && !messageId)
  const liveStatus = useLiveSignal<HTMLSpanElement>(s.id, s.status)
  const scroll = useRef<HTMLDivElement>(null)
  const actions = useRef<HTMLButtonElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    function outside(event: Event) {
      // Branch comparison opens a native dialog from a portal inside this menu.
      if (document.querySelector('dialog[open]')) return
      if (
        !actions.current?.contains(event.target as Node) &&
        !popover.current?.contains(event.target as Node)
      )
        show('')
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || document.querySelector('dialog[open]')) return
      show('')
      actions.current?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [menu])
  function bottom() {
    if (messageId) {
      memory.positions.delete(threadKey(s))
      const tab = props.sub ? '?tab=' + encodeURIComponent(props.sub) : ''
      navigateHash('sessions/' + encodeURIComponent(s.id) + tab, true)
    }
    memory.positions.delete(position)
    pauseAt(undefined)
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }
  const list = s.messages,
    assistant = state.agents.find((a) => a.id === s.agentId),
    human = s.status === 'human'
  const waiting = waitingForCall(s)
  const turnId = s.pendingReply?.turnId ?? null
  const generating = !!entry?.pending || !!turnId || list.some((m) => m.streaming)
  const waitingText = useWaitingReply(s)
  const jobs = state.tasks.filter((t) => t.sessionId === s.id)
  const dialog = viewId && jobs.find((t) => t.id === viewId)
  // Several replies can share the same millisecond, and an approval may
  // finish mid-turn. Never attach a sibling request to the closest timestamp.
  const intentTurn = new Map(s.intents.map((i) => [i.id, i.messageId]))
  const lookups = useLookupHistory(s, state.tasks)
  const quotes = useChatQuotes(s, state.tasks, lookups)
  const feeLinks = useFeeLinks(s, state.tasks)
  const ordinal = focus?.ordinal
  const evidenceId = useId()
  const approvalOrigin = !!messageId && !!focus && fromApproval(s.id, messageId, undefined, jobs)
  const quoteOrigin = !!messageId && !!focus && fromQuote(s.id, messageId, quotes)
  const returning = approvalOrigin || quoteOrigin
  // Include only this turn's own tasks and its verified clarification
  // candidates. A similar order number in another turn is not a link.
  const scoped = focus?.jobs ?? []
  const choices =
    focus && messageId
      ? jobs.filter((job) => !scoped.includes(job) && relatedWithdrawal(job, s, messageId))
      : []
  const attention = (focus === undefined ? jobs : choices.length ? [...scoped, ...choices] : scoped).filter(
    (t) => t.status === 'waiting_approval' || t.status === 'uncertain' || !!t.withdrawalChoice,
  )
  const last = list.at(-1)
  const call = async (route: string) => {
    if (changing) return
    show('')
    statusPending(route)
    try {
      const body = route === 'interrupt' ? { turnId } : {}
      const response = await postWithDeadline('/sessions/' + s.id + '/' + route, body).catch(failed)
      if (response && route === 'end') askEnd(false)
    } finally {
      statusPending('')
    }
  }
  useLayoutEffect(() => {
    const el = scroll.current
    if (!el) return
    const restore = () => {
      if (!el.clientHeight) return
      if (target.current && !memory.positions.has(position)) {
        const node = target.current.getBoundingClientRect()
        const viewport = el.getBoundingClientRect()
        el.scrollTop += node.top - viewport.top - Math.max(0, (viewport.height - node.height) / 2)
        memory.positions.set(position, el.scrollTop)
      } else el.scrollTop = memory.positions.get(position) ?? el.scrollHeight
    }
    restore()
    if (returning) target.current?.focus({ preventScroll: true })
    const observer = new ResizeObserver(restore)
    observer.observe(el)
    return () => observer.disconnect()
  }, [position, memory, returning])
  useEffect(() => {
    if (s.unread) void action('/sessions/' + s.id + '/read')
  }, [s.id, s.unread])
  async function send(value?: string) {
    // Read the current draft at submission. Keystrokes are local to SessionComposer.
    const current = memory.drafts.get(key)
    if (waiting || memory.closed || current?.pending || (value !== undefined && current)) return
    const { text = '', files = [], clientMessageId: retry } = current ?? {}
    const msg = (value ?? text).trim()
    if (!msg && !files.length) return
    const clientMessageId = retry || crypto.randomUUID()
    const outgoing = { clientMessageId, files, text: value ?? text, pending: true }
    memory.set(key, outgoing)
    show('')
    bottom()
    try {
      const attachments = await encodeFiles(files, tr)
      if (memory.closed || memory.drafts.get(key) !== outgoing) return
      await deliver(s.id, {
        text: msg,
        attachments,
        expectedStatus: s.status,
        clientMessageId,
      })
      if (memory.drafts.get(key) === outgoing) memory.set(key, { text: '', pending: false, files: [] })
    } catch (error) {
      if (memory.drafts.get(key) === outgoing) {
        memory.set(key, {
          ...outgoing,
          pending: false,
          error:
            error instanceof TypeError
              ? '发送未确认，请重试'
              : (error as Error).message || '发送未确认，请重试',
        })
      }
    }
  }
  return (
    <div className="conversation">
      <div className="conversation-head">
        <button className="icon-btn back-btn" onClick={back} aria-label={tr('会话列表')}>
          <ArrowLeft size={18} />
        </button>
        <div className="visitor">
          <div>
            <h2 className="ellipsis">{s.name}</h2>
            {s.fork ? (
              <button className="tag orange" onClick={() => go('quality', s.fork!.messageId, 'metrics')}>
                {tr('沙盒 · 原轮次')} ↗
              </button>
            ) : (
              s.simulation?.sandbox && <span className="tag orange">{tr('沙盒')}</span>
            )}
            {!waiting && (
              <span className="live-status" ref={liveStatus}>
                <i className={'dot ' + s.status} />
                {tr(statuses[s.status])}
              </span>
            )}
          </div>
          <p>
            <ChannelIcon channel={s.channel} />
            {phoneSummary(s, tr)}
            <span>·</span>
            {s.id}
            {s.demo ? tr(' · 示例') : ''}
          </p>
        </div>
        <div className="space" />
        {!waiting && s.status !== 'ended' && (
          <button
            className="btn sm takeover"
            disabled={!!changing}
            onClick={() => call(s.status === 'active' ? 'takeover' : 'resume')}
          >
            {s.status === 'active' ? <UserRoundCheck size={15} /> : <Play size={15} />}
            {s.status === 'active' ? tr('人工接管') : tr('恢复 AI')}
          </button>
        )}
        <button
          className="icon-btn"
          ref={actions}
          aria-expanded={!!menu}
          aria-label={tr('会话操作')}
          disabled={!!changing}
          onClick={() => show(menu ? '' : 'actions')}
        >
          <Ellipsis size={19} />
        </button>
        <button className="icon-btn ins-toggle" aria-label={tr('运行状态')} onClick={toggle}>
          <PanelRight size={17} />
        </button>
        {menu === 'actions' && (
          <div ref={popover} className="popover head-menu">
            <EffectSwitch {...effects} />
            {(s.fork || forks) && <BranchButton state={state} go={go} seed={s.id} />}
            <button
              onClick={() => {
                show('')
                compare()
              }}
            >
              <Columns2 size={15} />
              {tr('对比会话')}
            </button>
            {s.status !== 'ended' && s.channel !== 'sim' && (
              <button onClick={() => go('voice', s.id)}>
                <AudioLines size={15} />
                {tr('打开语音交互')}
              </button>
            )}
            <button onClick={() => navigateHash('trace/' + encodeURIComponent(s.id) + '?view=apm')}>
              <Activity size={15} />
              {tr('会话 APM')}
            </button>
            <button onClick={() => go('trace', s.id)}>
              <Activity size={15} />
              {tr('链路与回放')}
            </button>
            {!waiting && s.status === 'active' && (
              <button onClick={() => call('pause')}>
                <Pause size={15} />
                {tr('暂停接待')}
              </button>
            )}
            {s.status !== 'ended' && (
              <button
                className="danger"
                onClick={() => {
                  show('')
                  askEnd(true)
                }}
              >
                <Square size={15} />
                {tr('结束会话')}
              </button>
            )}
          </div>
        )}
      </div>
      {messageId && (
        <div className="session-context">
          <span>
            {ordinal
              ? tr('已定位到第 {n} 轮').replace('{n}', String(ordinal))
              : list.some((m) => m.id === messageId)
                ? tr('定位到搜索结果')
                : tr('未找到此消息')}
          </span>
          {approvalOrigin && <button onClick={() => history.back()}>{tr('返回审批')}</button>}
          {quoteOrigin && <button onClick={() => history.back()}>{tr('返回申请')}</button>}
          <button onClick={bottom}>{tr('查看完整会话')}</button>
        </div>
      )}
      {effects.enabled && <IntentMeteors compact session={s} state={state} />}
      <div
        className="transcript"
        ref={scroll}
        onClick={() => show('')}
        onScroll={(e) => {
          const el = e.currentTarget
          if (!el.clientHeight) return
          const reading = !!messageId || el.scrollHeight - el.clientHeight - el.scrollTop > 20
          if (reading) memory.positions.set(position, el.scrollTop)
          else memory.positions.delete(position)
          if (reading !== away) pauseAt(reading ? list.length : undefined)
        }}
      >
        <div ref={body}>
          <div className="since">
            <span>
              {new Date(s.createdAt).toDateString() === new Date().toDateString()
                ? tr('今天 ') + stamp(s.createdAt)
                : format(s.createdAt)}
            </span>
          </div>
          {!list.length && s.phone && (waiting || s.status === 'ended') ? (
            <div className="welcome">
              <Phone size={28} />
              <h3>{phoneSummary(s, tr)}</h3>
              <p>{s.phone.purpose || tr('此次通话没有对话内容')}</p>
            </div>
          ) : (
            !list.length && (
              <div className="welcome">
                <Avatar size={48} />
                <h3>
                  {assistant?.name} {tr('已就绪')}
                </h3>
                <p>{tr('输入客户消息，查看识别出的意图和触发的业务操作。')}</p>
              </div>
            )
          )}
          {list.map((m, n) => {
            const lookup = m.turnId ? lookups.get(m.turnId) : undefined
            if (m.role === 'system' && !m.card && !m.source)
              return (
                <div
                  className="system-line"
                  data-live-item=""
                  data-outcome={m.outcome}
                  key={m.id}
                  ref={messageId === m.id ? target : undefined}
                  data-match={messageId === m.id || undefined}
                >
                  {m.text}
                  {(m.source || lookup?.follow) && (
                    <KnowledgeCitation reply={m} session={s} lookup={lookup} />
                  )}
                </div>
              )
            const user = m.role === 'user'
            const branches = user ? forks?.get(m.id) : undefined
            const prev = list[n - 1]
            const related = user
              ? []
              : jobs
                  .filter((t) => {
                    const owner = intentTurn.get(t.intentId)
                    if (m.turnId && owner) return m.role === 'assistant' && owner === m.turnId
                    return prev && prev.createdAt <= t.createdAt && t.createdAt <= m.createdAt
                  })
                  .reverse()
            const completed = related.filter((t) => t.status === 'completed' && t.updatedAt <= m.createdAt)
            const task = completed.length === 1 ? completed[0] : undefined
            const design = task && state.cards?.find((c) => c.published?.capabilityId === task.capabilityId)
            return (
              <div
                className="turn"
                data-live-item=""
                key={m.id}
                ref={messageId === m.id ? target : undefined}
                {...(returning && messageId === m.id
                  ? {
                      tabIndex: -1,
                      role: 'group',
                      'aria-label': tr('已定位到第 {n} 轮').replace('{n}', String(ordinal)),
                      'aria-describedby': evidenceId,
                    }
                  : {})}
                data-match={messageId === m.id || undefined}
              >
                {related.map((job) => {
                  const withdrawal = withdrawalSummary(job, s)
                  return (
                    <div key={job.id} className="tool-call">
                      <button onClick={() => view(job.id)}>
                        <Wrench size={13} />{' '}
                        {inquiryTaskLabel(job, s, tr) ||
                          state.capabilities.find((c) => c.id === job.capabilityId)?.name ||
                          job.capabilityId}{' '}
                        {related.length > 1 && typeof job.input.orderId === 'string' && (
                          <>
                            <span>·</span> {job.input.orderId}
                          </>
                        )}
                        <span>·</span>{' '}
                        {tr(
                          feeAuthorization(job)
                            ? feeLabel[feeAuthorization(job)!]
                            : (beforeExecution(job)?.label ?? statuses[job.status]),
                        )}
                        {withdrawal && (
                          <span
                            className="tool-withdrawal"
                            data-reviewed={!!job.reconciliation || withdrawal === '客户确认保留' || undefined}
                          >
                            {tr(withdrawal)}
                          </span>
                        )}
                        {job.status === 'completed' && ' ' + (job.updatedAt - job.createdAt) + ' ms'}
                        <ChevronRight size={13} />
                      </button>
                    </div>
                  )
                })}
                <div className={'message ' + (user ? 'incoming' : 'outgoing')}>
                  {m.role === 'operator' ? (
                    <img className="avatar" src="/avatars/26.jpg" width={32} height={32} alt="" />
                  ) : (
                    <Avatar s={user ? s : undefined} size={32} />
                  )}
                  <div className="msg-content">
                    <div className="who">
                      {user ? s.name : m.role === 'operator' ? state.settings.operator : assistant?.name}
                      {m.role === 'assistant' && <em>AI</em>}
                      <time>{stamp(m.createdAt)}</time>
                      <InterruptedReply message={m} />
                      {m.inherited && <small>{tr('继承记录')}</small>}
                      {user && !m.inherited && (
                        <span className="turn-links">
                          <button onClick={() => go('quality', m.id, 'metrics')}>{tr('查看轮次')}</button>
                          <button onClick={() => go('quality', 'm:' + s.id + ':' + m.id, 'cases')}>
                            {tr('收录 Badcase')}
                          </button>
                        </span>
                      )}
                    </div>
                    <div
                      className="bubble"
                      id={returning && messageId === m.id ? evidenceId : undefined}
                      data-streaming={m.streaming || undefined}
                      title={m.model}
                    >
                      {m.streaming ? (
                        <StreamingText message={m} fallback={waitingText || tr('正在生成…')} />
                      ) : (
                        m.text
                      )}
                      {m.streaming && <i className="cursor" aria-hidden="true" />}
                      {m.attachments?.map((f, i) => (
                        <a key={i} download={f.name} href={f.url}>
                          {f.mime.startsWith('image/') ? (
                            <img src={f.url} alt={f.name} loading="lazy" decoding="async" />
                          ) : (
                            f.name
                          )}
                        </a>
                      ))}
                    </div>
                    {(m.caseInfo?.feeClarification || m.caseInfo?.feeWithoutOrder) && (
                      <FeeClarification
                        input={m}
                        session={s}
                        link={feeLinks.get(m.id)}
                        state={state}
                        open={(id) => go('executions', id)}
                      />
                    )}
                    {user && quotes.has(m.id) && <ChatQuotes proofs={quotes.get(m.id)!} id={s.id} />}
                    {branches && branches.length > 0 && (
                      <BranchButton
                        seed={branches[0].id}
                        state={state}
                        go={go}
                        label={tr('分支') + ' · ' + branches.length}
                      />
                    )}
                    {m.card && (
                      <ResultCard
                        card={m.card}
                        onSend={
                          !waiting && s.status === 'active' && !generating && !entry
                            ? (value) => void send(value)
                            : undefined
                        }
                      />
                    )}
                    {m.card && (
                      <div className="session-related">
                        {task && (
                          <button onClick={() => go('executions', task.id)}>
                            {tr('查看任务')} <ArrowUpRight size={12} />
                          </button>
                        )}
                        {design && (
                          <button onClick={() => go('cards', design.id)}>
                            {tr('当前模板')} <ArrowUpRight size={12} />
                          </button>
                        )}
                        <button onClick={() => go('trace', s.id)}>
                          {tr('执行链路')} <ArrowUpRight size={12} />
                        </button>
                      </div>
                    )}
                    {(m.source || lookup?.follow) && (
                      <KnowledgeCitation reply={m} session={s} lookup={lookup} />
                    )}
                  </div>
                </div>
              </div>
            )
          })}
          {(generating || waitingText) && !last?.streaming && last?.role === 'user' && (
            <div className="system-line">{waitingText || tr('正在处理请求…')}</div>
          )}
        </div>
      </div>
      {away && (!messageId || unread > 0) && (
        <div className="session-bottom">
          <button className="btn sm" onClick={bottom}>
            <ArrowDown size={13} />
            {tr('回到最新')}
            {unread > 0 && <b aria-hidden="true">{unread > 99 ? '99+' : unread}</b>}
          </button>
        </div>
      )}
      {!!attention.length && (
        <div className="session-attention">
          {attention.map((t) => {
            const turn = intentTurn.get(t.intentId) ?? ''
            const lookup = lookups.get(turn)
            const consent = feeAuthorization(t)
            const quote = quotes.get(turn)?.find((p) => (p.split || p.authorization) && p.taskId === t.id)
            const scope = lookup?.task?.id === t.id && !lookup.unverified ? lookup.context?.query : undefined
            return (
              <div className="approve" key={t.id}>
                {t.status === 'uncertain' ? <ClipboardList size={16} /> : <ShieldCheck size={16} />}
                <span>
                  {inquiryTaskLabel(t, s, tr) ||
                    state.capabilities.find((c) => c.id === t.capabilityId)?.name ||
                    t.capabilityId}
                  {scope && ' · ' + scope}
                  {typeof t.input.orderId === 'string' ? ' · ' + t.input.orderId : ''} ·{' '}
                  {tr(
                    consent
                      ? feeLabel[consent]
                      : t.withdrawalChoice
                        ? t.status === 'uncertain'
                          ? '待核实 · 客户提到撤回'
                          : '撤回待确认'
                        : t.receipt?.withdrawalAt
                          ? '客户已请求撤回'
                          : t.status === 'uncertain'
                            ? '待核实'
                            : retainedEvidence(t, s)
                              ? '客户确认保留 · 仍需审批'
                              : '需要审批',
                  )}
                </span>
                <button
                  className="btn sm"
                  data-pending-quote={quote?.taskId}
                  aria-label={quote ? tr('查看任务') + ' · ' + quote.orderId : undefined}
                  onClick={() => (quote ? openChatQuote(s.id, quote, 'pending') : go('executions', t.id))}
                >
                  {tr('查看任务')}
                </button>
              </div>
            )
          })}
        </div>
      )}
      {waiting ? (
        <div className="inactive">
          {phoneStatus(s, tr)}
          <button className="btn sm primary" onClick={() => go('voice', s.id)}>
            {tr('继续电话仿真')} <ArrowUpRight size={13} />
          </button>
        </div>
      ) : s.channel === 'sim' && s.status === 'active' ? (
        <div className="inactive">{tr('通话中，接管后可向此终端发送语音回复。')}</div>
      ) : s.status === 'active' || human ? (
        <SessionComposer
          s={s}
          memory={memory}
          go={go}
          generating={generating}
          send={send}
          interrupt={() => void call('interrupt')}
        />
      ) : (
        <div className="inactive">
          {s.status === 'ended' ? tr('会话已结束') : tr('接待已暂停')}
          <button
            className="btn sm"
            onClick={() => (s.status === 'ended' ? go('trace', s.id) : call('resume'))}
          >
            {s.status === 'ended' ? tr('查看回放') : tr('继续接待')}
          </button>
        </div>
      )}
      {ending && s.status !== 'ended' && (
        <Modal
          title={tr('结束会话')}
          onClose={() => {
            if (!changing) askEnd(false)
          }}
          width={430}
        >
          <div className="form">
            <p>
              <strong>{s.name}</strong> · {s.id}
            </p>
            <p className="muted">{tr('结束后无法继续回复本次会话。已提交的任务仍会保留。')}</p>
            <div className="foot">
              <button className="btn" disabled={!!changing} onClick={() => askEnd(false)}>
                {tr('取消')}
              </button>
              <button className="btn danger" disabled={!!changing} onClick={() => void call('end')}>
                {tr('确认结束')}
              </button>
            </div>
          </div>
        </Modal>
      )}
      {dialog && (
        <Modal title={tr('能力调用')} onClose={() => view(undefined)}>
          <div className="form">
            <div className="between">
              <span>
                {inquiryTaskLabel(dialog, s, tr) ||
                  state.capabilities.find((c) => c.id === dialog.capabilityId)?.name ||
                  dialog.capabilityId}
              </span>
              <FeeStatus task={dialog} />
            </div>
            {feeAuthorization(dialog) && (
              <p role="status" className="op-warning">
                {tr(feeNotice[feeAuthorization(dialog)!])}
              </p>
            )}
            <WithdrawalNotice task={dialog} session={s} />
            <OrderFlowOutcome flow={orderFlowOutcome(jobs, dialog.intentId, s.id)} current={dialog} />
            {dialog.status === 'uncertain' && (
              <p role="status">
                {tr(
                  dialog.orderOperation
                    ? '请在业务系统核对原订单和操作，勿重复提交。'
                    : '结果未确认，请在业务系统中核实。为避免重复执行，已禁止直接重试。',
                )}
              </p>
            )}
            {dialog.reconciliation && (
              <p>
                {tr('已人工核实')} · {tr(dialog.reconciliation.outcome === 'executed' ? '已执行' : '未执行')}
              </p>
            )}
            <Json value={{ input: dialog.input, result: dialog.result, error: dialog.error }} />
            {dialog.resultDeferred === true && <ToolResult id={dialog.id} />}
            <button className="btn" onClick={() => go('executions', dialog.id)}>
              {tr('查看业务操作')} <ExternalLink size={14} />
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}
export function Sessions(props: PageProps) {
  const tr = useT()
  const { state, go, id } = props
  const [compact, setCompact] = useState(() => matchMedia('(max-width:700px)').matches)
  useEffect(() => {
    const query = matchMedia('(max-width:700px)')
    const resize = () => setCompact(query.matches)
    query.addEventListener('change', resize)
    return () => query.removeEventListener('change', resize)
  }, [])
  const [compare, pick] = useState<string[]>()
  const memory = getSessionMemory(tenantPrefix + '|' + props.user?.id)
  const inbox = useInbox(state.sessions, props, memory)
  const { list, first, scope } = inbox
  const [ins, toggle] = useState(memory.inspectorOpen)
  const [create, show] = useState(false)
  // The compact inbox has no open conversation. Mounting a hidden default
  // conversation would acknowledge messages before the user opens them.
  const s = id
    ? state.sessions.find((row) => row.id === id)
    : compact
      ? undefined
      : (list.find((row) => row.id === first) ?? list[0])
  const focus = useMemo(() => {
    const message = props.messageId
    if (!message || !s) return undefined
    const turns = buildTurns({
      sessions: [s],
      tasks: state.tasks.filter((t) => t.sessionId === s.id),
      events: state.events.filter((e) => e.sessionId === s.id),
    })
    return turns.find((t) => t.input.id === message || t.responses.some((m) => m.id === message)) ?? null
  }, [props.messageId, s, state.tasks, state.events])
  useVisibleSession(props.visibleSession, s?.id)
  useEffect(() => {
    if (!ins || !s) return
    const dismiss = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        !matchMedia('(max-width:1110px)').matches ||
        document.querySelector('dialog[open]')
      )
        return
      toggle(false)
      document.querySelector<HTMLButtonElement>('.conversation .ins-toggle')?.focus()
    }
    window.addEventListener('keydown', dismiss)
    return () => window.removeEventListener('keydown', dismiss)
  }, [ins, s?.id])
  useLayoutEffect(() => {
    memory.inspectorOpen = ins
    if (!scope && !id && s) memory.first = s.id
  }, [memory, ins, id, s?.id, scope])
  function backToList() {
    const previous = visit()?.previous || ''
    if (/^#sessions(?:[?]|$)/.test(previous) || /^#sessions\/[^?]+\?tab=compare$/.test(previous))
      history.back()
    else go('sessions', undefined, props.sub)
  }
  return (
    <div className={'sessions' + (id ? ' opened' : '') + (ins ? ' flipped' : '')}>
      <SessionInbox
        {...inbox}
        s={s}
        props={props}
        memory={memory}
        compare={() => pick(s ? [s.id] : [])}
        create={() => show(true)}
        open={(item) => {
          toggle(false)
          go('sessions', item.id)
        }}
      />
      <Divider side="left" memory={memory} />
      {s ? (
        <>
          <Conversation
            key={draftKey(s)}
            focus={focus}
            memory={memory}
            s={s}
            props={props}
            back={backToList}
            compare={() => pick([s.id])}
            toggle={() => toggle(!ins)}
          />
          <Divider side="right" memory={memory} />
          <aside className="inspector">
            <button
              className="icon-btn ins-close"
              aria-label={tr('关闭运行状态')}
              onClick={() => toggle(false)}
            >
              <X size={16} />
            </button>
            <Inspector
              key={props.messageId}
              focus={focus}
              {...props}
              memory={memory}
              session={s}
              onBranch={(id) => {
                toggle(false)
                go('sessions', id)
              }}
            />
          </aside>
        </>
      ) : (
        <div className="session-recovery session-missing">
          {id ? tr('未找到此会话') : tr('暂无会话')}
          {id && (
            <button className="btn sm" onClick={backToList}>
              {tr('返回会话列表')}
            </button>
          )}
        </div>
      )}
      {compare && (
        <SessionPicker
          state={state}
          initial={compare}
          onClose={() => pick(undefined)}
          onApply={(ids) => {
            pick(undefined)
            go('sessions', ids.join(','), 'compare')
          }}
        />
      )}
      {create && <NewSession {...props} onClose={() => show(false)} />}
    </div>
  )
}
