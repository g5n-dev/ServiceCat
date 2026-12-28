import { AudioLines, Split } from 'lucide-react'
import type { ModelDecision, VoiceWindow } from '../conversation'
import type { Turn } from '../turns'
import {
  voicePlan,
  type VoiceCandidate,
  type VoiceGuidance,
  type VoicePath as TriggerPath,
  type VoiceRouting,
} from '../sim'
import { useT } from './i18n'

const reasons: Record<string, string> = {
  human: '人工接管',
  configured: '按设备配置',
  policy: '业务规则优先',
  intent: '转写终稿交给工作区',
  guided: '实时模型收到工作区引导',
  greeting: '问候语一致',
  disagreement: '识别不一致',
  unavailable: '实时模型不可用',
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
const modelStatus: Record<ModelDecision['candidates'][number]['status'], string> = {
  selected: '已采用',
  discarded: '未采用',
  failed: '失败',
  cancelled: '已取消',
}
const routeStatus: Record<VoiceCandidate['status'], string> = {
  ...modelStatus,
  transcribed: '仅使用转写',
  skipped: '已跳过',
  timeout: '超时',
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
        Object.hasOwn(modelStatus, c.status),
    )
  )
}

export function ModelPath({ turn }: { turn: Turn }) {
  const tr = useT()
  const route =
    turn.input.caseInfo?.modelDecision ?? turn.events.find((e) => e.type === 'model.arbitrated')?.data
  if (!modelDetails(route)) return null
  const selected = route.candidates.find((c) => c.status === 'selected')
  return (
    <section className="tt-route tt-models" aria-label={tr('文本模型仲裁')}>
      <div className="td-heading">
        <h3>
          <Split size={16} />
          {tr('文本模型仲裁')}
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
            <span>{tr(modelStatus[c.status])}</span>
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

const triggers = {
  workspace: '工作区对话',
  greeting: '实时问候候选',
  transcript: '实时转写分流',
  realtime: '实时模型回复',
  operator: '人工接管',
} satisfies Record<TriggerPath['trigger'], string>

const outputs = {
  tts: '工作区 TTS',
  audio: '原生语音',
  operator: '坐席回复',
  none: '仅显示文字',
} satisfies Record<TriggerPath['playback'], string>

const steps = {
  intent: '意图判断',
  order: '订单状态',
  logistics: '物流状态',
  knowledge: '知识检索',
  clarify: '消歧追问',
  guidance: '话术引导',
} satisfies Record<VoiceGuidance['steps'][number], string>

function VoiceTrigger({ routing }: { routing: VoiceRouting }) {
  const tr = useT()
  const { input, trigger, playback, guidance } = routing
  // Historical records have no trigger evidence. Never guess from the device's current settings.
  if (!trigger || !Object.hasOwn(triggers, trigger) || (input !== 'asr' && input !== 'realtime')) return null
  if (!playback || !Object.hasOwn(outputs, playback)) return null
  const guided =
    guidance &&
    (guidance.status === 'applied' || guidance.status === 'fallback') &&
    Number.isFinite(guidance.durationMs) &&
    Array.isArray(guidance.steps) &&
    guidance.steps.every((s) => typeof s === 'string' && Object.hasOwn(steps, s))
  const tools =
    trigger === 'workspace' || trigger === 'transcript'
      ? '按工作区策略'
      : guided && guidance.status === 'applied'
        ? '只读子流程'
        : '此路径不触发'
  return (
    <dl className="tt-trigger">
      <div>
        <dt>{tr('输入来源')}</dt>
        <dd>{tr(input === 'asr' ? '工作区 ASR' : '实时模型转写')}</dd>
      </div>
      <div>
        <dt>{tr('触发方式')}</dt>
        <dd>{tr(triggers[trigger])}</dd>
      </div>
      <div>
        <dt>{tr('播报路径')}</dt>
        <dd>{tr(outputs[playback])}</dd>
      </div>
      <div>
        <dt>{tr('预取与工具')}</dt>
        <dd>{tr(tools)}</dd>
      </div>
      {guided && (
        <div className="tt-guidance">
          <dt>
            {tr('回复前子流程')} · <b>{tr(guidance.status === 'applied' ? '已注入' : '已转工作区')}</b> ·{' '}
            {guidance.durationMs} ms
            {guidance.early === true && <> · {tr('终稿前已生成候选')}</>}
          </dt>
          {guidance.steps.length > 0 && <dd>{guidance.steps.map((s) => tr(steps[s])).join(' → ')}</dd>}
        </div>
      )}
    </dl>
  )
}

const signalActions = { hold: '暂缓播放', interrupt: '打断', continue: '继续播放', resume: '恢复播放' }
const signalKinds = {
  onset: '语音起点',
  empty: '未识别到语音',
  pending: '等待语义确认',
  stop: '停止请求',
  correct: '用户纠正',
  backchannel: '短暂附和',
  normal: '正常语句',
}
const signalSources = { asr: '工作区 ASR', realtime: '实时模型转写', vad: 'VAD' }
const observed = {
  agreed: '转写一致',
  disagreed: '识别不一致',
  timeout: '复核超时',
  unavailable: '复核不可用',
  cancelled: '已取消',
}

function label(labels: Record<string, string>, key: unknown) {
  return typeof key === 'string' && Object.hasOwn(labels, key) ? labels[key] : undefined
}

// An observer never competes for playback. A transport receipt is independent
// from both the model's draft and the voice policy decision.
function VoiceEvidence({ turn }: { turn: Turn }) {
  const tr = useT()
  const rows = []
  for (const { id, type, data } of turn.events) {
    if (type === 'audio.speech.started' || type === 'voice.signal') {
      const source = label(signalSources, data.source)
      const action = label(signalActions, data.action)
      const kind = label(signalKinds, data.kind)
      if (!source || !action) continue
      rows.push(
        <li key={id}>
          <div>
            {type === 'voice.signal' && <>{tr('本地语义判定')} · </>}
            <b>{tr(source)}</b>
            {kind && <> · {tr(kind)}</>}
          </div>
          <span>{tr(action)}</span>
        </li>,
      )
    } else if (type === 'voice.observed') {
      const status = label(observed, data.status)
      const { provider, durationMs } = data
      if (!status || (provider !== 'openai' && provider !== 'dashscope')) continue
      rows.push(
        <li key={id}>
          <div>
            <b>{tr('独立转写复核')}</b> · {provider === 'openai' ? 'OpenAI' : 'DashScope'}
          </div>
          <span>{tr(status)}</span>
          <small>
            {typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
              ? durationMs + ' ms'
              : '—'}
          </small>
        </li>,
      )
    } else if (type === 'sim.interrupted') {
      const { consumedBytes } = data
      if (typeof consumedBytes !== 'number' || !Number.isSafeInteger(consumedBytes) || consumedBytes < 0)
        continue
      rows.push(
        <li key={id}>
          <div>{tr('打断时终端确认消耗')}</div>
          <span>{consumedBytes} B</span>
        </li>,
      )
    }
  }
  const draft = turn.input.caseInfo?.interruptedSpeech
  if (!rows.length && !draft) return null
  return (
    <section className="tt-route" aria-label={tr('语音控制记录')}>
      {!!rows.length && <ul>{rows}</ul>}
      {draft && (
        <details>
          <summary>{tr('打断时的生成片段（实际播出内容未知）')}</summary>
          <p>{draft}</p>
        </details>
      )}
    </section>
  )
}

const owners = { workspace: '工作区对话', native: '实时模型', operator: '人工坐席' }

export function VoicePath({ turn }: { turn: Turn }) {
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
      <VoiceEvidence turn={turn} />
      {!!windows?.length && <SpeechWindows windows={windows} />}
    </>
  )
  if (!decision) return delivery
  const detail = saved ?? event?.routing
  const routing = routingDetails(detail) ? detail : undefined
  // The legacy engine describes the reply, not the configured primary.
  const mode = decision.mode
  const plan =
    mode === 'cascade' || mode === 'parallel' || mode === 'realtime' ? voicePlan({ engine: mode }) : undefined
  const primary =
    routing?.primary === 'cascade' || routing?.primary === 'realtime' ? routing.primary : plan?.primary
  const owner = label(owners, routing?.output)
  const summary = [
    primary && tr('主引擎'),
    primary && tr(primary === 'realtime' ? '端到端' : '级联'),
    owner && tr('回复方'),
    owner && tr(owner),
    typeof decision.provider === 'string' && decision.provider !== 'workspace' && decision.provider,
  ]
    .filter(Boolean)
    .join(' · ')
  if (!routing && !primary && decision.engine !== 'cascade' && decision.engine !== 'realtime') return delivery
  const reason = typeof decision.reason === 'string' ? decision.reason : ''
  const reasonLabel =
    reason === 'greeting' && primary === 'realtime'
      ? tr('允许原生语音回复问候')
      : Object.hasOwn(reasons, reason)
        ? tr(reasons[reason])
        : reason
  return (
    <section className="tt-route" aria-label={tr('语音仲裁')}>
      <div className="td-heading">
        <h3>
          <AudioLines size={16} />
          {tr('语音仲裁')}
        </h3>
        {routing && (
          <small>
            {tr('仲裁耗时')} · {routing.durationMs} ms
          </small>
        )}
      </div>
      <p>
        <strong>{summary}</strong>
        {summary && reasonLabel && ' · '}
        {reasonLabel}
      </p>
      {routing && <VoiceTrigger routing={routing} />}
      {delivery}
      {routing && (
        <>
          <ul>
            {routing.candidates.map((c) => {
              // Prior snapshots marked the workspace selected even when a valid
              // real-time transcript went straight to the dialogue runtime.
              const asr = c.engine === 'cascade'
              if (
                asr &&
                routing.input === 'realtime' &&
                c.requested === undefined &&
                !c.model &&
                c.durationMs === undefined
              )
                return null
              const role = asr
                ? '工作区 ASR'
                : plan?.greetingCandidate || routing.trigger === 'greeting'
                  ? '实时问候候选'
                  : '实时模型'
              return (
                <li key={c.engine} data-status={c.status}>
                  <div>
                    <b>{tr(role)}</b>
                    {c.provider !== 'workspace' && ' · ' + c.provider}
                    {typeof c.requested === 'boolean' && (
                      <> · {tr(c.requested ? '已发起请求' : '未发起请求')}</>
                    )}
                    {c.model && (
                      <code>
                        {c.model}
                        {c.status !== 'transcribed' && typeof c.voice === 'string' && ' · ' + c.voice}
                      </code>
                    )}
                  </div>
                  <span>{tr(routeStatus[c.status])}</span>
                  <small>{c.durationMs === undefined ? '—' : c.durationMs + ' ms'}</small>
                </li>
              )
            })}
          </ul>
          <small>
            {tr('提供给实时模型的历史消息')} · {routing.historyMessages}
            {routing.candidates.some((c) => c.requested === true) && (
              <> · {tr('请求记录不代表服务商已计费。')}</>
            )}
          </small>
        </>
      )}
    </section>
  )
}
