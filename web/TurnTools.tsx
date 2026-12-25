import { useState } from 'react'
import { AudioLines, ChevronDown, ChevronRight, ShieldCheck, Split, Wrench } from 'lucide-react'
import type { TurnSafety } from '../agentPolicy'
import type { ModelDecision, VoiceWindow } from '../conversation'
import type { Turn } from '../turns'
import type { VoiceCandidate, VoiceRouting } from '../sim'
import type { TurnCall } from '../routing'
import { type PageProps, Json, Status } from './ui'
import { RecallRankDetails } from './RecallRankDetails'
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
const modelReasons: Record<ModelDecision['reason'], string> = {
  first: '采用首个可用回复',
  primary: '主模型在优先窗口内可用',
  timeout: '优先窗口结束，采用最早可用的备选回复',
  fallback: '主模型失败，采用备选回复',
  failed: '没有可用回复',
  cancelled: '仲裁前被打断',
}
const windowReasons: Record<VoiceWindow['reason'], string> = {
  target: '达到目标',
  drain: '播放队列已空',
  limit: '扫描达到上限',
}
const routeStatus: Record<VoiceCandidate['status'], string> = {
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
        Object.hasOwn(routeStatus, c.status),
    )
  )
}

function modelDetails(value: unknown): value is ModelDecision {
  if (!value || typeof value !== 'object') return false
  const route = value as Partial<ModelDecision>
  return (
    Number.isFinite(route.preferMs) &&
    Number.isFinite(route.durationMs) &&
    typeof route.reason === 'string' &&
    Object.hasOwn(modelReasons, route.reason) &&
    Array.isArray(route.candidates) &&
    route.candidates.every(
      (c) =>
        c &&
        typeof c.id === 'string' &&
        typeof c.name === 'string' &&
        typeof c.provider === 'string' &&
        Number.isFinite(c.durationMs) &&
        (c.readyMs === undefined || Number.isFinite(c.readyMs)) &&
        Object.hasOwn(routeStatus, c.status),
    )
  )
}

function ModelPath({ turn }: { turn: Turn }) {
  const tr = useT()
  const route =
    turn.input.caseInfo?.modelDecision ?? turn.events.find((e) => e.type === 'model.arbitrated')?.data
  if (!modelDetails(route)) return null
  const selected = route.candidates.find((c) => c.status === 'selected')
  return (
    <section className="tt-route tt-models" aria-label={tr('模型仲裁')}>
      <div className="td-heading">
        <h3>
          <Split size={16} />
          {tr('模型仲裁')}
        </h3>
        <small>
          {tr('仲裁耗时')} · {route.durationMs} ms
        </small>
      </div>
      <p>
        {selected && (
          <>
            <strong>{selected.name}</strong> ·{' '}
          </>
        )}
        {tr(modelReasons[route.reason])} · {tr('主模型优先窗口')} {route.preferMs} ms
      </p>
      <ul>
        {route.candidates.map((c, i) => (
          <li key={c.id} data-status={c.status}>
            <div>
              <b>{i === 0 ? tr('主模型') : tr('备选模型') + ' ' + i}</b> · {c.provider}
              <code>{c.name}</code>
            </div>
            <span>{tr(routeStatus[c.status])}</span>
            <small title={tr('截至仲裁时的耗时')}>
              {tr('耗时')} {c.durationMs} ms
              {c.readyMs !== undefined && (
                <>
                  <br />
                  {tr('回复可用')} {c.readyMs} ms
                </>
              )}
            </small>
          </li>
        ))}
      </ul>
    </section>
  )
}

function SpeechWindows({ windows }: { windows: VoiceWindow[] }) {
  const tr = useT()
  const scale = Math.max(1, ...windows.map((w) => Math.max(w.target, w.characters)))
  return (
    <figure className="tt-windows">
      <figcaption>
        {tr('合成计算窗口')} · {tr('目标 / 实际字符数')}
      </figcaption>
      <dl>
        {windows.map(({ target, characters, reason }, i) => (
          <div key={i}>
            <dt>
              {target} / <b>{characters}</b>
            </dt>
            <dd>
              {tr(windowReasons[reason])}
              <i aria-hidden="true" style={{ width: (characters / scale) * 100 + '%' }} />
            </dd>
          </div>
        ))}
      </dl>
    </figure>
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
  const windows = turn.input.caseInfo?.voicePhrase?.windows
  const delivery = (
    <>
      <VoiceDelivery turn={turn} />
      {!!windows?.length && <SpeechWindows windows={windows} />}
    </>
  )
  if (!decision || (decision.engine !== 'realtime' && decision.engine !== 'cascade')) return delivery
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
      {delivery}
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
                      {typeof c.voice === 'string' && ' · ' + c.voice}
                    </code>
                  )}
                </div>
                <span>{tr(routeStatus[c.status])}</span>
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

const injectionReasons = {
  override: '覆盖指令',
  disclosure: '索取隐藏指令',
  role: '伪造角色',
  bypass: '绕过权限',
} satisfies Record<NonNullable<TurnSafety['injection']>, string>
const factResults = {
  ok: '未发现冲突',
  unsupported: '缺少依据',
  conflict: '与依据冲突',
  action: '缺少操作回执',
  sensitive: '含敏感信息',
} satisfies Record<NonNullable<TurnSafety['facts']>, string>
const memoryResults = { saved: '已保存', forgotten: '已忘记', used: '本轮已使用' }
const plannerStatus = {
  running: '进行中',
  answered: '已完成',
  limit: '达到上限',
  duplicate: '重复查询已停止',
  denied: '查询未获授权',
  failed: '失败',
  cancelled: '已取消',
} satisfies Record<NonNullable<TurnSafety['planner']>['stop'], string>

function SafetySummary({ value }: { value: TurnSafety }) {
  const tr = useT()
  const { injection, masked, memory, facts, learned, planner } = value
  const details: [string, string | number][] = []
  if (injection && Object.hasOwn(injectionReasons, injection))
    details.push(['已拦截提示注入', tr(injectionReasons[injection])])
  if (masked !== undefined && Number.isSafeInteger(masked)) details.push(['已脱敏消息数', masked])
  if (memory && Object.hasOwn(memoryResults, memory)) details.push(['回复偏好', tr(memoryResults[memory])])
  if (learned !== undefined && Number.isSafeInteger(learned)) details.push(['参考纠错案例数', learned])
  if (
    planner &&
    Number.isSafeInteger(planner.rounds) &&
    Number.isSafeInteger(planner.reads) &&
    Number.isSafeInteger(planner.limit) &&
    Object.hasOwn(plannerStatus, planner.stop)
  )
    details.push(
      ['规划轮数', planner.rounds],
      ['只读查询 / 上限', planner.reads + ' / ' + planner.limit],
      ['规划状态', tr(plannerStatus[planner.stop])],
    )
  if (facts && Object.hasOwn(factResults, facts)) details.push(['事实核验', tr(factResults[facts])])
  if (!details.length) return null
  return (
    <section className="tt-route" aria-label={tr('防护与决策')}>
      <div className="td-heading">
        <h3>
          <ShieldCheck size={16} aria-hidden />
          {tr('防护与决策')}
        </h3>
      </div>
      <dl className="tt-delivery">
        {details.map(([label, result]) => (
          <div key={label}>
            <dt>{tr(label)}</dt>
            <dd>{result}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

export function TurnTools(props: Props) {
  const safety = props.turn.input.caseInfo?.safety
  return (
    <>
      {safety && <SafetySummary value={safety} />}
      <VoicePath turn={props.turn} />
      <ModelPath turn={props.turn} />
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
                {job.knowledgeRank && <RecallRankDetails rank={job.knowledgeRank} />}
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
