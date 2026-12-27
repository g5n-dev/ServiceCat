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
import { DashboardFilter, matchesSession, carryFilter, ranges, type Drilldown } from './DashboardFilter'
import {
  currentDraft,
  fromApproval,
  seedVisitState,
  useVisitState,
  useVisibleSession,
  visit,
  navigateHash,
} from './navigation'
import { useT } from './i18n'
import { IntentMeteors, EffectSwitch, useIntentEffect } from './IntentMeteors'
import { ResultCard } from './ResultCard'
import { InterruptedReply } from './InterruptedReply'
import { AttachmentDraft, AttachmentPicker, encodeFiles } from './Attachments'
import { getSessionMemory, draftKey, threadKey, type SessionMemory } from './sessionMemory'
import { eventLabels } from './eventLabels'
import { phoneStatus, phoneSummary, waitingForCall } from './phoneView'
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useId,
  useSyncExternalStore,
  useRef,
  useState,
  type PointerEvent,
} from 'react'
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
  Mic,
  PanelRight,
  ArrowDown,
  Pause,
  Phone,
  Play,
  Plus,
  Radio,
  Search,
  Send,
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
  api,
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
          <div className="confidence">
            <i style={{ width: rate + '%' }} />
          </div>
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
}: Inspection & { memory: SessionMemory; messageId?: string }) {
  const tr = useT()
  const [tab, select] = useVisitState(
    messageId ? 'inspector.focus.tab' : 'inspector.tab',
    messageId ? 0 : memory.inspectorTab,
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
      <div className="ins-tabs">
        {[tr('运行状态'), tr('会话信息')].map((name, i) => (
          <button key={i} onClick={() => select(i)} className={i === tab ? 'chosen' : ''}>
            {name}
          </button>
        ))}
      </div>
      <div
        className="ins-scroll"
        ref={panel}
        onScroll={(e) => memory.positions.set(key, e.currentTarget.scrollTop)}
      >
        {tab === 0 ? (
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
  const key = draftKey(s)
  const messageId = props.messageId
  const position = threadKey(s) + (messageId ? ':' + messageId : '')
  const target = useRef<HTMLDivElement>(null)
  const entry = memory.drafts.get(key) || { text: '', files: [], pending: false }
  const { text: draft, files, pending } = entry
  const [viewId, view] = useState<string>()
  const [ending, askEnd] = useState(false)
  const [changing, statusPending] = useState('')
  const [away, setAway] = useState(memory.positions.has(position))
  const scroll = useRef<HTMLDivElement>(null),
    input = useRef<HTMLTextAreaElement>(null)
  const edited = useRef(false)
  function write(text: string) {
    edited.current = true
    memory.set(key, { text, files, pending: false })
  }
  function bottom() {
    if (messageId) {
      memory.positions.delete(threadKey(s))
      navigateHash('sessions/' + encodeURIComponent(s.id), true)
    }
    memory.positions.delete(position)
    setAway(false)
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }
  const list = s.messages,
    assistant = state.agents.find((a) => a.id === s.agentId),
    human = s.status === 'human'
  const waiting = waitingForCall(s)
  const turnId = s.pendingReply?.turnId ?? null
  const generating = !!turnId || list.some((m) => m.streaming)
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
  useLayoutEffect(() => {
    if (!memory.positions.has(position) && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight
  }, [list.length, last?.text, memory, position])
  useEffect(() => {
    if (s.unread) void action('/sessions/' + s.id + '/read')
  }, [s.id, s.unread])
  useEffect(() => {
    if (!edited.current || waiting || s.status !== 'active' || pending || generating || !draft) return
    const timer = setTimeout(
      () => void action('/sessions/' + s.id + '/partial', { text: draft, turnId }),
      260,
    )
    return () => clearTimeout(timer)
  }, [draft, s.id, s.status, pending, generating, turnId, waiting])
  async function send(value = draft) {
    const msg = value.trim()
    if (waiting || memory.closed || memory.drafts.get(key)?.pending || (!msg && !files.length)) return
    const clientMessageId = entry.clientMessageId || crypto.randomUUID()
    const outgoing = { clientMessageId, files, text: value, pending: true }
    memory.set(key, outgoing)
    edited.current = false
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
  const snippet = human
    ? ['您好，我来帮您处理。', '请稍等，我正在核实。', '感谢您的耐心等待。']
    : ['帮我查一下昨天的订单', '查询 SC20260519 的物流', '如果昨天的订单没发货，就帮我取消', '帮我转人工']
  return (
    <div className="conversation">
      <div className="conversation-head">
        <button className="icon-btn back-btn" onClick={back} aria-label={tr('会话列表')}>
          <ArrowLeft size={18} />
        </button>
        <div className="visitor">
          <div>
            <h2 className="ellipsis">{s.name}</h2>
            {s.simulation?.sandbox && <span className="tag orange">{tr('沙盒')}</span>}
            {!waiting && (
              <span className="live-status">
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
          <div className="popover head-menu">
            <EffectSwitch {...effects} />
            <button
              onClick={() => {
                show('')
                compare()
              }}
            >
              <Columns2 size={15} />
              {tr('对比会话')}
            </button>
            {s.status !== 'ended' && (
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
        onLoadCapture={() => {
          if (!memory.positions.has(position) && scroll.current)
            scroll.current.scrollTop = scroll.current.scrollHeight
        }}
        onScroll={(e) => {
          const el = e.currentTarget
          if (!el.clientHeight) return
          const reading = el.scrollHeight - el.clientHeight - el.scrollTop > 20
          if (reading) memory.positions.set(position, el.scrollTop)
          else memory.positions.delete(position)
          setAway(reading)
        }}
      >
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
                data-outcome={m.outcome}
                key={m.id}
                ref={messageId === m.id ? target : undefined}
                data-match={messageId === m.id || undefined}
              >
                {m.text}
                {(m.source || lookup?.follow) && <KnowledgeCitation reply={m} session={s} lookup={lookup} />}
              </div>
            )
          const user = m.role === 'user'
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
                  <div className="who" style={{ flexWrap: 'wrap' }}>
                    {user ? s.name : m.role === 'operator' ? state.settings.operator : assistant?.name}
                    {m.role === 'assistant' && <em>AI</em>}
                    <time>{stamp(m.createdAt)}</time>
                    <InterruptedReply message={m} />
                    {user && (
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
                    title={m.model}
                  >
                    {m.text || (m.streaming ? waitingText || tr('正在生成…') : '')}
                    {m.streaming && <i className="cursor" />}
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
                  {m.card && (
                    <ResultCard
                      card={m.card}
                      onSend={
                        !waiting &&
                        s.status === 'active' &&
                        !pending &&
                        !generating &&
                        !files.length &&
                        !draft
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
        {last?.role === 'user' && turnId === last.id && (
          <div className="system-line">{waitingText || tr('正在处理请求…')}</div>
        )}
      </div>
      {/* A focused turn already provides this action above the transcript. */}
      {away && !messageId && (
        <div className="session-bottom">
          <button className="btn sm" onClick={bottom}>
            <ArrowDown size={13} />
            {tr('回到最新')}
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
      ) : s.status === 'active' || human ? (
        <div className="composer">
          {entry.error && (
            <div role="alert" className="session-context send-error">
              <span>{tr(entry.error)}</span>
              <button onClick={() => void send()} disabled={pending || generating}>
                {tr('重试发送')}
              </button>
            </div>
          )}
          <AttachmentDraft
            files={files}
            change={(files) => memory.set(key, { text: draft, files, pending: false })}
            disabled={pending}
          />
          <textarea
            ref={input}
            readOnly={pending}
            rows={2}
            maxLength={12000}
            value={draft}
            onChange={(e) => {
              write(e.target.value)
              if (!e.target.value && !human)
                void action('/sessions/' + s.id + '/partial', { text: '', turnId })
            }}
            placeholder={human ? tr('输入人工回复…') : tr('模拟客户发送消息…')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void send()
              }
            }}
          />
          <div className="compose-bar">
            <AttachmentPicker
              files={files}
              change={(files) => memory.set(key, { text: draft, files, pending: false })}
              disabled={pending}
            />
            <button
              className="icon-btn"
              title={tr('常用语')}
              disabled={pending}
              onClick={() => show(menu ? '' : 'texts')}
            >
              <MessageSquareText size={17} />
            </button>
            <button className="icon-btn" title={tr('进入语音交互')} onClick={() => go('voice', s.id)}>
              <Mic size={17} />
            </button>
            <div className="space" />
            {pending && !last?.streaming && !list.some((m) => m.clientMessageId === entry.clientMessageId) ? (
              <span className="muted">{tr('正在发送…')}</span>
            ) : generating ? (
              <button className="btn sm" disabled={!!changing} onClick={() => call('interrupt')}>
                <Square size={13} />
                {tr('停止生成')}
              </button>
            ) : (
              <>
                <span className="shortcut">{tr('↵ 发送')}</span>
                <button
                  className="btn primary send"
                  onClick={() => void send()}
                  disabled={pending || (!draft.trim() && !files.length)}
                >
                  <Send size={15} />
                  {tr('发送')}
                </button>
              </>
            )}
          </div>
          {menu === 'texts' && (
            <div className="popover snippets">
              {snippet.map((line) => (
                <button
                  key={line}
                  onClick={() => {
                    write((draft + line).slice(0, 12000))
                    show('')
                    input.current?.focus()
                  }}
                >
                  {line}
                </button>
              ))}
            </div>
          )}
        </div>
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
            <button className="btn" onClick={() => go('executions', dialog.id)}>
              {tr('查看业务操作')} <ExternalLink size={14} />
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}
function NewSession({ state, go, onClose }: PageProps & { onClose: () => void }) {
  const tr = useT()
  const [name, setName] = useState(''),
    [agentId, choose] = useState(state.agents.find((a) => a.enabled)?.id || ''),
    [channel, setChannel] = useState('chat')
  const [pending, wait] = useState(false)
  const [error, warn] = useState('')
  const active = useRef(false)
  const attempt = useRef<{ signature: string; id: string } | undefined>(undefined)
  const enabled = state.agents.some((a) => a.enabled && a.id === agentId)
  const close = () => {
    if (!pending) onClose()
  }
  return (
    <Modal title={tr('新建会话')} onClose={close}>
      <form
        className="form"
        onSubmit={async (e) => {
          e.preventDefault()
          if (active.current || !enabled) return
          active.current = true
          wait(true)
          warn('')
          const origin = visit()?.key
          const signature = JSON.stringify([agentId, name, channel])
          if (attempt.current?.signature !== signature)
            attempt.current = { signature, id: crypto.randomUUID() }
          try {
            const s = await api<Session>(
              '/sessions',
              { agentId, name, channel, clientSessionId: attempt.current.id },
              'POST',
              AbortSignal.timeout(12000),
            )
            if (visit()?.key !== origin) return
            onClose()
            go(channel === 'chat' ? 'sessions' : 'voice', s.id)
          } catch (error) {
            warn(
              error instanceof TypeError || (error as Error).name === 'TimeoutError'
                ? '创建失败，请重试'
                : (error as Error).message,
            )
          } finally {
            active.current = false
            wait(false)
          }
        }}
      >
        <label className="field">
          {tr('访客名称')}
          <input
            data-initial-focus
            disabled={pending}
            maxLength={60}
            placeholder={tr('留空自动生成')}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="field">
          {tr('接待智能体')}
          <select disabled={pending} value={agentId} onChange={(e) => choose(e.target.value)}>
            {state.agents.map((a) => (
              <option key={a.id} value={a.id} disabled={!a.enabled}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {tr('交互方式')}
          <select disabled={pending} value={channel} onChange={(e) => setChannel(e.target.value)}>
            <option value="chat">{tr('网页聊天')}</option>
            <option value="voice">{tr('实时语音')}</option>
            <option value="phone">{tr('电话仿真 · 呼入')}</option>
            <option value="avatar">{tr('数字人仿真')}</option>
          </select>
        </label>
        {error && (
          <div role="alert" className="danger">
            {tr(error)}
          </div>
        )}
        {!enabled && (
          <div className="session-context">
            {tr('未启用任何智能体')}
            <button type="button" onClick={() => go('agents')}>
              {tr('配置智能体')}
            </button>
          </div>
        )}
        <div className="foot">
          <button type="button" className="btn" disabled={pending} onClick={close}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={pending || !enabled}>
            {pending ? tr('正在创建…') : tr('开始会话')}
          </button>
        </div>
      </form>
    </Modal>
  )
}
function Divider({ side }: { side: 'left' | 'right' }) {
  function resize(e: PointerEvent<HTMLDivElement>) {
    const parent = e.currentTarget.parentElement!,
      rect = parent.getBoundingClientRect()
    function move(ev: globalThis.PointerEvent) {
      const x = side === 'left' ? ev.clientX - rect.left : rect.right - ev.clientX
      parent.style.setProperty('--' + side, Math.min(400, Math.max(225, x)) + 'px')
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', () => window.removeEventListener('pointermove', move), {
      once: true,
    })
  }
  return (
    <div
      className={'separator ' + side}
      onPointerDown={resize}
      onDoubleClick={(e) => e.currentTarget.parentElement?.style.removeProperty('--' + side)}
    />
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
  const sorted = [...state.sessions].sort((a, b) => b.updatedAt - a.updatedAt)
  const memory = getSessionMemory(tenantPrefix + '|' + props.user?.id)
  useSyncExternalStore(memory.subscribe, memory.snapshot)
  const inbox = useRef<HTMLDivElement>(null)
  const [scope, setScope] = useVisitState<Drilldown | undefined>('dashboard.filter', undefined)
  const cutoff = scope ? Date.now() - ranges[scope.range] : 0
  const [first] = useVisitState('inbox.first', (!scope && memory.first) || sorted[0]?.id)
  const initial = state.sessions.find((s) => s.id === (id || first))
  const tab = ['active', 'human', 'ended'].includes(props.sub || '') ? props.sub! : ''
  const [q, search] = useVisitState('inbox.q', scope ? '' : memory.q),
    [ins, toggle] = useState(memory.inspectorOpen),
    [create, show] = useState(false),
    [channel, filter] = useVisitState('inbox.channel', scope ? '' : memory.channel)
  const term = q.trim().toLowerCase()
  const list = sorted.filter(
    (s) =>
      (!scope ||
        ((scope.interval
          ? s.createdAt >= scope.interval.from && s.createdAt < scope.interval.to
          : s.updatedAt >= cutoff) &&
          matchesSession(s, scope) &&
          (scope.metric !== 'active' || s.status !== 'ended'))) &&
      (!channel || s.channel === channel || s.phone?.direction === channel) &&
      (!tab || (tab === 'active' ? ['active', 'paused'].includes(s.status) : s.status === tab)) &&
      (!term ||
        s.name.toLowerCase().includes(term) ||
        s.id.toLowerCase().includes(term) ||
        s.messages.some(
          (m) =>
            m.text.toLowerCase().includes(term) ||
            m.attachments?.some((f) => f.name.toLowerCase().includes(term)),
        )),
  )
  // The compact inbox has no open conversation. Mounting a hidden default
  // conversation would acknowledge messages before the user opens them.
  const s = id ? initial : compact ? undefined : initial && list.includes(initial) ? initial : list[0]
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
    if (scope) return
    memory.channel = channel
    memory.q = q
    if (!id && s) memory.first = s.id
  }, [memory, q, tab, ins, channel, id, s?.id, scope])
  useLayoutEffect(() => {
    if (!scope && inbox.current) inbox.current.scrollTop = memory.inboxTop
  }, [memory, id, scope])
  function clearFilters() {
    setScope(undefined)
    search('')
    filter('')
    memory.channel = memory.q = ''
    if (tab) navigateHash('sessions' + (id ? '/' + encodeURIComponent(id) : ''), true)
  }
  function backToList() {
    const previous = visit()?.previous || ''
    if (/^#sessions(?:[?]|$)/.test(previous) || /^#sessions\/[^?]+\?tab=compare$/.test(previous))
      history.back()
    else go('sessions', undefined, props.sub)
  }
  return (
    <div className={'sessions' + (id ? ' opened' : '') + (ins ? ' flipped' : '')}>
      <section className="inbox">
        <div className="inbox-head">
          <div className="between">
            <h2>
              {tr('会话列表')}{' '}
              <span>
                {list.length}
                {list.length !== sorted.length && ' / ' + sorted.length}
              </span>
            </h2>
            <div className="row">
              <button
                className="btn sm inbox-compare"
                aria-label={tr('对比会话')}
                title={tr('对比会话')}
                onClick={() => pick(s ? [s.id] : [])}
              >
                <Columns2 size={15} />
                <span>{tr('对比')}</span>
              </button>
              <button
                className="icon-btn new"
                aria-label={tr('新建会话')}
                title={tr('新建会话')}
                onClick={() => show(true)}
              >
                <Plus size={17} />
              </button>
            </div>
          </div>
          <div className="lookup-row">
            <div className="lookup">
              <Search size={15} />
              <input
                type="search"
                aria-label={tr('搜索会话')}
                placeholder={tr('搜索会话')}
                value={q}
                onChange={(e) => search(e.target.value)}
              />
            </div>
            <select
              className={channel ? 'filtered' : ''}
              value={channel}
              aria-label={tr('筛选渠道')}
              onChange={(e) => filter(e.target.value)}
            >
              <option value="">{tr('所有渠道')}</option>
              {Object.entries(channels).map(([key, name]) => (
                <option key={key} value={key}>
                  {tr(name)}
                </option>
              ))}
              <option value="inbound">{tr('电话呼入')}</option>
              <option value="outbound">{tr('电话呼出')}</option>
            </select>
          </div>
          <div className="filters">
            {Object.entries({
              '': tr('全部'),
              active: tr('AI 接待'),
              human: tr('人工'),
              ended: tr('已结束'),
            }).map(([key, label]) => (
              <button
                key={key}
                className={key === tab ? 'chosen' : ''}
                onClick={() => {
                  props.onSub?.(key || 'all')
                  carryFilter(scope)
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {scope && (
            <DashboardFilter
              scope={scope}
              agent={state.agents.find((a) => a.id === scope.agent)?.name}
              clear={() => setScope(undefined)}
            />
          )}
        </div>
        <div
          className="session-list"
          ref={inbox}
          onScroll={(e) => {
            if (!scope && e.currentTarget.clientHeight) memory.inboxTop = e.currentTarget.scrollTop
          }}
        >
          {s && !list.includes(s) && (
            <div className="session-context">
              <span>{tr('当前会话不在筛选结果中')}</span>
              <button onClick={clearFilters}>{tr('清除筛选')}</button>
            </div>
          )}
          {list.map((item) => (
            <button
              className={'session-item' + (item.id === s?.id ? ' selected' : '')}
              key={item.id}
              onClick={() => {
                toggle(false)
                go('sessions', item.id)
                if (scope) {
                  carryFilter(scope)
                  seedVisitState('inbox.q', q)
                  seedVisitState('inbox.channel', channel)
                }
              }}
            >
              <span className="face">
                <Avatar s={item} size={38} />
                <i className={'dot ' + item.status} />
              </span>
              <span className="item-copy">
                <span className="between">
                  <b className="ellipsis">{item.name}</b>
                  {memory.drafts.has(draftKey(item)) && (
                    <span className="session-draft">
                      {memory.drafts.get(draftKey(item))?.pending ? tr('发送中') : tr('草稿')}
                    </span>
                  )}
                  <time>{stamp(item.updatedAt)}</time>
                </span>
                <span className="preview ellipsis">
                  {item.messages.at(-1)?.text ||
                    item.phone?.purpose ||
                    (item.phone && item.status === 'ended' ? tr('此次通话没有对话内容') : tr('等待输入…'))}
                </span>
                <span className="source">
                  <ChannelIcon channel={item.channel} />
                  <span className="ellipsis">{phoneSummary(item, tr)}</span>
                  {item.simulation?.sandbox && <span className="tag orange">{tr('沙盒')}</span>}
                  {item.status === 'human' && <span className="tag orange">{tr('人工')}</span>}
                  <span className="space" />
                  {!!item.unread && <em>{item.unread}</em>}
                </span>
              </span>
            </button>
          ))}
          {!list.length && (
            <div className="session-recovery">
              {sorted.length ? tr('没有匹配的会话') : tr('暂无会话')}
              {sorted.length > 0 && !s && (
                <button className="btn sm" onClick={clearFilters}>
                  {tr('清除筛选')}
                </button>
              )}
            </div>
          )}
        </div>
      </section>
      <Divider side="left" />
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
          <Divider side="right" />
          <aside className="inspector">
            <button
              className="icon-btn ins-close"
              aria-label={tr('关闭运行状态')}
              onClick={() => toggle(false)}
            >
              <X size={16} />
            </button>
            <Inspector key={props.messageId} {...props} memory={memory} session={s} focus={focus} />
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
