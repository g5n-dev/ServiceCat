import { ShareBar } from './ShareBar'
import { PreparationLog } from './TurnTools'
import { orderFlowOutcome } from '../execution'
import { OrderInquiry, InquiryStatus } from './OrderInquiry'
import { OrderFlowOutcome } from './OrderFlowOutcome'
import type { Turn } from '../turns'
import { TopicDiagnosis } from './TopicControl'
import { currentDraft, navigateHash } from './navigation'
import { useT } from './i18n'
import { useState } from 'react'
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
  'voice.playback': ['浏览器播放回执', AudioLines, 'blue'],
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
      {current?.preloads && <PreparationLog {...current.preloads} />}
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
