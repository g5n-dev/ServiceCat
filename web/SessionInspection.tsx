import { ReplayButton } from './IntentSignals'
import { useIntentGroup } from './intentChoice'
import { latestIntent } from './dialogueTimeline'
import { IntentInspector } from './IntentInspector'
import { ShareBar } from './ShareBar'
import { PreparationLog } from './TurnTools'
import { orderFlowOutcome } from '../execution'
import { OrderInquiry, InquiryStatus } from './OrderInquiry'
import { OrderFlowOutcome } from './OrderFlowOutcome'
import type { Turn } from '../turns'
import { TopicDiagnosis } from './TopicControl'
import { navigateHash } from './navigation'
import { useT } from './i18n'
import { useContext, useState } from 'react'
import { RecordedSchedules } from './MessageSchedule'
import { eventLabels } from './eventLabels'
import {
  Activity,
  ArrowUpRight,
  AudioLines,
  Ban,
  Box,
  Check,
  ChevronRight,
  ClipboardList,
  MessageCircle,
  MessageSquareText,
  Phone,
  Radio,
  ShieldCheck,
  Sparkles,
  Square,
  Target,
  Zap,
} from 'lucide-react'
import type { EventRecord, Session } from '../shared'
import { Empty, format, Json, Modal, type PageProps } from './ui'
import './session-inspection.css'

function EventDetails({ event, onClose }: { event: EventRecord; onClose: () => void }) {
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
export type Inspection = { session: Session; focus?: Turn | null } & Pick<PageProps, 'state' | 'go'>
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
  // Preserve the full log behind “查看全部”. Repeated queue internals
  // shouldn't displace the estimate, decision and actual receipt here.
  const notable = current.filter(
    (e) =>
      ![
        'execution.created',
        'execution.validated',
        'execution.verifying',
        'planning.prepared',
        'planning.ready',
      ].includes(e.type),
  )
  const stagesToShow = (notable.length ? notable : current).slice(-9)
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
      {stagesToShow.map((e) => {
        const [name, Icon, color] =
          stages[e.type] ||
          (e.type.startsWith('phone.') && eventLabels[e.type]
            ? ([eventLabels[e.type], Phone, 'accent'] as const)
            : ([eventLabels[e.type] || '状态更新', Activity, 'muted'] as const))
        return (
          <button className="stage" data-step={e.type} key={e.id} onClick={() => set(e)}>
            <span className="ico" style={{ color: 'var(--' + color + ')' }}>
              <Icon size={14} />
            </span>
            <span>
              <strong>
                {tr(session.channel === 'chat' && e.type === 'asr.partial.received' ? '临时输入' : name)}
              </strong>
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
  const last = focus === undefined ? latestIntent(session) : undefined
  const { group, explicit, choose, current, reordered } = useIntentGroup(session, last, focus)
  const review = new Set(
    state.tasks.filter((t) => t.sessionId === session.id && t.status === 'uncertain').map((t) => t.intentId),
  )
  const schedules = useContext(RecordedSchedules)
  const schedule = current?.messageId && schedules?.get(current.messageId)
  function activity(intent: NonNullable<typeof current>) {
    const row = schedule && schedule.rows.find((r) => r.intent.id === intent.id)
    if (row) {
      if (row.status === 'dependent') return <span className="tag orange">{tr('等待前置')}</span>
      if (row.status === 'unavailable') return <span className="tag red">{tr('前置未通过')}</span>
      if (row.status === 'withdrawal') return <span className="tag orange">{tr('撤回待核实')}</span>
    }
    return (
      <InquiryStatus
        intent={intent}
        fallback={review.has(intent.id) ? 'uncertain' : (row && row.status) || intent.status}
      />
    )
  }
  const rate = Math.round((current?.confidence || 0) * 100)
  const [expanded, expand] = useState(false)
  return (
    <section className="intent">
      <div className="between">
        <h3>
          <Target size={17} />{' '}
          {focus ? tr('第 {n} 轮意图').replace('{n}', String(focus.ordinal)) : tr('当前意图')}
        </h3>
        {current && activity(current)}
      </div>
      <IntentInspector
        key={session.id}
        session={session}
        state={state}
        intent={current}
        live={focus === undefined}
        open={() => expand(true)}
      />
      {current ? (
        <>
          {group.length > 1 && (
            <div
              className="intent-list"
              role="group"
              aria-label={tr('同轮意图')}
              onKeyDown={(e) => {
                if (!(e.target instanceof Element) || e.altKey || e.ctrlKey || e.metaKey) return
                const item = e.target.closest<HTMLButtonElement>('button[aria-pressed]')
                if (!item) return
                const buttons = Array.from(
                  e.currentTarget.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
                )
                const n = buttons.indexOf(item)
                let next: number
                if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = n + 1
                else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = n - 1
                else if (e.key === 'Home') next = 0
                else if (e.key === 'End') next = group.length - 1
                else return
                e.preventDefault()
                const target = (next + group.length) % group.length
                choose(group[target].id)
                buttons[target].focus()
              }}
            >
              {group.map((intent, index) => (
                <button
                  key={intent.id}
                  aria-pressed={intent.id === current.id}
                  onClick={() => choose(intent.id)}
                >
                  <b>{index + 1}</b>
                  <span className="ellipsis">
                    {intent.parentIntentId ? '↳ ' : ''}
                    {intent.inquiryFor
                      ? tr('查询进度')
                      : state.rules.find((r) =>
                          intent.ruleId ? r.id === intent.ruleId : r.type === intent.type,
                        )?.name || intent.type}
                    {(intent.entities.orderId || intent.priority !== undefined) && (
                      <small>
                        {intent.entities.orderId}
                        {intent.priority !== undefined && (
                          <span>
                            {intent.entities.orderId && ' · '}
                            {tr('优先级')} {intent.priority}
                          </span>
                        )}
                        {reordered && !!intent.rank && (
                          <span> · {tr('规划第 {n} 项').replace('{n}', String(intent.rank))}</span>
                        )}
                      </small>
                    )}
                  </span>
                  {activity(intent)}
                </button>
              ))}
              <button onClick={() => go('quality', current.messageId, 'metrics')}>
                {tr('查看轮次')}
                <ChevronRight size={13} />
              </button>
            </div>
          )}
          {current.type !== 'unknown' && Number.isFinite(current.confidence) && (
            <>
              <div className="between metric">
                <span title={tr('由匹配规则与订单信息计算')}>{tr('置信度')}</span>
                <b>{rate}%</b>
              </div>
              <ShareBar className="confidence" value={rate} total={100} />
            </>
          )}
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
          {current.preloads && <PreparationLog key={current.id} {...current.preloads} compact />}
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
      <ReplayButton session={session} state={state} focus={focus} recognition={explicit?.id} />
    </section>
  )
}
