import { useState } from 'react'
import { AudioLines, ChevronDown, ChevronRight, Wrench } from 'lucide-react'
import type { Turn } from '../turns'
import type { VoiceCandidate, VoiceRouting } from '../sim'
import type { TurnCall } from '../routing'
import { type PageProps, Json, Status } from './ui'
import { ToolResult } from './ToolResult'
import { useT } from './i18n'
import './turn-tools.css'

const phase = { partial: '临时预取', final: '正式预取', binding: '参数预绑定', direct: '直接调度' }
const outcome = {
  prepared: '已准备',
  reused: '已复用',
  discarded: '已丢弃',
  stale: '已失效',
  dispatched: '已调度',
  miss: '未命中',
}
const reasons: Record<string, string> = {
  human: '人工接管',
  configured: '按设备配置',
  policy: '业务规则优先',
  greeting: '问候语一致',
  disagreement: '识别不一致',
  unavailable: '端到端不可用',
  timeout: '仲裁超时',
  changed: '等待期间会话或策略发生变化',
}
const voiceStatus: Record<VoiceCandidate['status'], string> = {
  selected: '已采用',
  discarded: '未采用',
  skipped: '已跳过',
  failed: '失败',
  timeout: '超时',
  cancelled: '已取消',
}

function routingDetails(value: unknown): value is VoiceRouting {
  if (!value || typeof value !== 'object') return false
  const route = value as Partial<VoiceRouting>
  return (
    Number.isFinite(route.durationMs) &&
    Number.isSafeInteger(route.historyMessages) &&
    Array.isArray(route.candidates) &&
    route.candidates.every(
      (c) =>
        c &&
        (c.engine === 'cascade' || c.engine === 'realtime') &&
        typeof c.provider === 'string' &&
        (c.model === undefined || typeof c.model === 'string') &&
        (c.durationMs === undefined || Number.isFinite(c.durationMs)) &&
        Object.hasOwn(voiceStatus, c.status),
    )
  )
}

function VoiceDelivery({ turn }: { turn: Turn }) {
  const tr = useT()
  const info = turn.input.caseInfo
  const phrase = info?.voicePhrase
  const peak = info?.modelQueuePeakBytes
  const first = info?.simDownlinkMs
  if (!phrase && peak === undefined && first === undefined) return null
  return (
    <dl className="tt-delivery">
      {phrase && (
        <>
          <div>
            <dt>{tr('首段入队')}</dt>
            <dd>{phrase.durationMs} ms</dd>
          </div>
          <div>
            <dt>{tr('增量入队段数')}</dt>
            <dd>{phrase.count}</dd>
          </div>
        </>
      )}
      {first !== undefined && (
        <div title={tr('首帧从语音分段结束算起，不含终端播放')}>
          <dt>Tvoice</dt>
          <dd>{first} ms</dd>
        </div>
      )}
      {peak !== undefined && (
        <div>
          <dt>{tr('模型音频队列峰值')}</dt>
          <dd>{(peak / 1024).toFixed(1)} KiB</dd>
        </div>
      )}
    </dl>
  )
}

function VoicePath({ turn }: { turn: Turn }) {
  const tr = useT()
  // The compact decision survives event rotation. Older traces may only
  // contain the winning path and its reason, without candidate timings.
  const saved = turn.input.caseInfo?.voiceRouting
  const event = saved ? undefined : turn.events.find((e) => e.type === 'voice.arbitrated')?.data
  const decision = saved ?? event
  if (!decision || (decision.engine !== 'realtime' && decision.engine !== 'cascade')) return null
  const detail = saved ?? event?.routing
  const routing = routingDetails(detail) ? detail : undefined
  const engine = (value: VoiceCandidate['engine']) => tr(value === 'realtime' ? '端到端' : '级联')
  const reason = typeof decision.reason === 'string' ? decision.reason : ''
  return (
    <section className="tt-route" aria-label={tr('语音仲裁')}>
      <div className="td-heading">
        <h3>
          <AudioLines size={16} />
          {tr('语音仲裁')}
          {decision.mode === 'parallel' && <span>{tr('双路并行')}</span>}
        </h3>
        {routing && (
          <small>
            {tr('仲裁耗时')} · {routing.durationMs} ms
          </small>
        )}
      </div>
      <p>
        <strong>
          {engine(decision.engine)}
          {typeof decision.provider === 'string' && ' · ' + decision.provider}
        </strong>
        {reason && <> · {Object.hasOwn(reasons, reason) ? tr(reasons[reason]) : reason}</>}
      </p>
      <VoiceDelivery turn={turn} />
      {routing && (
        <>
          <ul>
            {routing.candidates.map((c) => (
              <li key={c.engine} data-status={c.status}>
                <div>
                  <b>{engine(c.engine)}</b> · {c.provider}
                  {c.model && (
                    <code>
                      {c.engine === 'cascade' && 'ASR · '}
                      {c.model}
                    </code>
                  )}
                </div>
                <span>{tr(voiceStatus[c.status])}</span>
                <small>{c.durationMs === undefined ? '—' : c.durationMs + ' ms'}</small>
              </li>
            ))}
          </ul>
          <small>
            {tr('提供给实时模型的历史消息')} · {routing.historyMessages}
          </small>
        </>
      )}
    </section>
  )
}

export function PreparationLog({ calls, dropped = 0 }: { calls: TurnCall[]; dropped?: number }) {
  const tr = useT()
  return (
    <div className="tt-reads">
      {calls.map((c, i) => (
        <div key={i} data-state={c.outcome}>
          <span>
            {tr(phase[c.phase])}
            {c.phase === 'partial' ? ' · v' + c.revision : ''}
            {c.sourceRevision !== undefined && (
              <small>
                {' '}
                · {tr('沿用预取')} v{c.sourceRevision}
              </small>
            )}
          </span>
          <code>{c.capabilityId}</code>
          <b>{tr(outcome[c.outcome])}</b>
          <small title={c.phase === 'direct' ? tr('从规划开始到首次调度') : tr('准备耗时')}>
            {c.durationMs} ms
          </small>
        </div>
      ))}
      {!!dropped && (
        <small>
          {tr('更早的调用摘要已省略')} · {dropped}
        </small>
      )}
    </div>
  )
}

type Props = { turn: Turn } & Pick<PageProps, 'state' | 'go'>

export function TurnTools(props: Props) {
  return (
    <>
      <VoicePath turn={props.turn} />
      <ToolCalls {...props} />
    </>
  )
}

function ToolCalls({ turn, state, go }: Props) {
  const tr = useT()
  const [expanded, set] = useState('')
  const [limit, more] = useState(8)
  const plan = turn.input.caseInfo?.dispatch
  const jobs = turn.jobs
  if (!jobs.length && !plan?.calls?.length) return null
  const counts = plan?.calls?.filter((c) => c.phase !== 'direct').length || 0
  return (
    <section className="tt-panel">
      <div className="td-heading">
        <h3>
          <Wrench size={16} />
          {tr('工具与预取')}
        </h3>
        <small>
          {tr('任务')} {jobs.length} · {tr('预处理')} {counts}
        </small>
      </div>
      {!!plan?.calls?.length && <PreparationLog calls={plan.calls} dropped={plan.dropped} />}
      {jobs.slice(0, limit).map((job) => {
        const open = job.id === expanded
        const cap = state.capabilities.find((c) => c.id === job.capabilityId)
        const dep = typeof job.dependsOn === 'string' ? job.dependsOn : undefined
        const duration = ['completed', 'failed', 'cancelled', 'uncertain'].includes(job.status)
          ? Math.max(0, job.updatedAt - job.createdAt)
          : undefined
        return (
          <div key={job.id} className="tt-job">
            <button className="tt-row" aria-expanded={open} onClick={() => set(open ? '' : job.id)}>
              {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              <span>
                <b>{cap?.name || job.capabilityId}</b>
                <code>{job.capabilityId}</code>
              </span>
              <Status value={job.status} />
              <small title={tr('创建至结束，含等待')}>
                {duration === undefined ? '—' : duration + ' ms'}
              </small>
            </button>
            {open && (
              <div className="tt-data">
                <div>
                  <b>
                    {tr('尝试次数')} · {job.attempts}
                  </b>{' '}
                  <button
                    className="tm-related"
                    data-anchor={'job-' + job.id}
                    onClick={() => go('executions', job.id)}
                  >
                    {tr('查看任务')} ↗
                  </button>
                </div>
                <code>{job.id}</code>
                {dep && (
                  <button className="tm-related" onClick={() => go('executions', dep)}>
                    {tr('前置任务')} · {dep}
                  </button>
                )}
                {job.error && (
                  <p role="alert" className="danger">
                    {job.error}
                  </p>
                )}
                <small>{tr('输入参数')}</small>
                <Json value={job.input} />
                {(job.resultDeferred === true || job.result !== undefined) && (
                  <>
                    <small>{tr('返回结果')}</small>
                    {job.resultDeferred === true ? <ToolResult id={job.id} /> : <Json value={job.result} />}
                  </>
                )}
              </div>
            )}
          </div>
        )
      })}
      {jobs.length > limit && (
        <button className="btn sm" onClick={() => more(limit + 8)}>
          {tr('加载更多')} · {jobs.length - limit}
        </button>
      )}
    </section>
  )
}
