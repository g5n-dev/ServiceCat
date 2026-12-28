import { useId, useState } from 'react'
import {
  enginePreset,
  primaryEngines,
  voicePlan,
  voiceHistoryLimit,
  type SimDevice,
  type SimEngine,
  type VoicePrimary,
} from '../sim'
import { useT } from './i18n'

const engines = { cascade: '级联', realtime: '端到端' } satisfies Record<VoicePrimary, string>
type Configure = (payload: {
  action: 'configure'
  primary: VoicePrimary
  greetingCandidate: boolean
  arbitrationMs: number
}) => void

function routeHint(d: SimDevice, engine: SimEngine) {
  if (engine === 'cascade') return '使用工作区语音识别、对话和语音合成。'
  if (d.hybridBudgetMs === 0) {
    if (engine === 'parallel') return '混合预算为 0，跳过问候候选，使用工作区语音识别与合成。'
    if (d.realtimeRouting === 'guided' || d.realtimeRouting === 'intent')
      return '混合预算为 0，实时模型只负责转写，工作区按策略处理并使用 TTS 回复。'
  }
  if (engine === 'parallel')
    return d.greetings?.length === 0
      ? '问候清单为空。不会请求问候候选，回复由工作区处理。'
      : '普通自动接待中，问候清单非空且无待办、通话背景、话题限制、指定流程或严格事实校验时，分段结束即可向实时模型发送整段音频。此时尚未判明意图，非问候或未采用也可能计费。仅当工作区 ASR 和候选转写命中同一授权问候且策略允许时，才播放候选。'
  if (d.realtimeRouting === 'guided')
    return '工作区可按策略向模型发送本地知识或订单状态。单号明确时可提前拟答，终稿核实后才播报。转交工作区时沿用有效终稿，使用 TTS 回复。'
  if (d.realtimeRouting !== 'intent') return '实时模型直接回复，不触发工作区预取或工具。'
  return d.greetings?.length === 0
    ? '问候清单为空。实时模型只提供转写终稿，工作区按策略处理并使用 TTS 回复。'
    : '等待转写终稿。只有规则允许的清单内问候使用原生语音，其他有效终稿交给工作区按策略处理并使用 TTS 回复。'
}

function remote(d: SimDevice) {
  return d.provider === 'dashscope' ? 'Qwen Omni Realtime' : 'OpenAI Realtime'
}

export function EndpointRouting({
  device: d,
  modelCount,
  disabled,
  apply,
}: {
  device: SimDevice
  modelCount?: number
  disabled: boolean
  apply: Configure
}) {
  const tr = useT()
  const { primary, greetingCandidate, observer } = voicePlan(d)
  const routed = primary === 'realtime' && (d.realtimeRouting ?? 'direct') !== 'direct'
  const workspace = primary === 'cascade' || routed
  return (
    <section className="sd-routing" aria-label={tr('语音路径')}>
      <div className="sd-pipeline">
        <strong>
          {tr('主引擎')} · {tr(engines[primary])}
        </strong>
        {primary === 'cascade' ? <span>ASR → {tr('工作区对话')} → TTS</span> : <span>{remote(d)}</span>}
        {routed && (
          <span>
            {tr(d.realtimeRouting === 'guided' && d.hybridBudgetMs !== 0 ? '只读结果注入' : '实时转写分流')}
          </span>
        )}
        {(greetingCandidate || routed) && d.hybridBudgetMs !== undefined && (
          <span>
            {tr('混合预算')} {d.hybridBudgetMs} ms
          </span>
        )}
        {workspace && modelCount && (
          <span>
            {tr('工作区文本模型上限')} × {modelCount}
          </span>
        )}
        {workspace && d.computeWindows && (
          <span>
            {tr('合成目标字数')} {d.computeWindows.join(' → ')}
          </span>
        )}
        {d.initialBytes !== undefined && (
          <span>
            {tr('流控起始窗口')} {(d.initialBytes / 1024).toFixed(1)} KiB
          </span>
        )}
      </div>
      {d.engine !== 'cascade' && (
        <div className="sd-route-note">
          <div className="sd-pipeline">
            {greetingCandidate && d.hybridBudgetMs !== 0 && (
              <>
                <b>{tr('实时问候候选')}</b>
                <span>{remote(d)}</span>
                <span>
                  {tr('仲裁等待')} {d.arbitrationMs ?? 350} ms
                </span>
              </>
            )}
            {(!greetingCandidate || d.hybridBudgetMs !== 0) && (
              <span>
                {tr('实时模型历史消息上限')} {voiceHistoryLimit(d)}
              </span>
            )}
          </div>
          <p>{tr(routeHint(d, d.engine))}</p>
        </div>
      )}
      {observer && (
        <div className="sd-route-note">
          <b>{tr('独立转写复核')}</b> · {observer === 'dashscope' ? 'DashScope' : 'OpenAI'} ·{' '}
          {tr('由部署配置。额外发送音频，仅比对转写，不参与回复或打断，可能单独计费。')}
        </div>
      )}
      {['idle', 'offline'].includes(d.status) &&
        ((greetingCandidate && d.hybridBudgetMs !== 0) || (d.allowedEngines?.length ?? 0) > 1) && (
          <Engine
            key={[d.id, d.engine, d.arbitrationMs, d.allowedEngines].join(':')}
            d={d}
            disabled={disabled}
            apply={apply}
          />
        )}
    </section>
  )
}

function Engine({ d, disabled, apply }: { d: SimDevice; disabled: boolean; apply: Configure }) {
  const tr = useT()
  const hint = useId()
  const allowed = d.allowedEngines ?? [d.engine]
  const options = primaryEngines(d)
  const [primary, choose] = useState<VoicePrimary>(voicePlan(d).primary)
  const [optedIn, toggle] = useState(voicePlan(d).greetingCandidate)
  const [ms, wait] = useState(String(d.arbitrationMs ?? 350))
  // Some bindings only authorize the candidate-enabled cascade preset.
  // Switching the primary may never grant plain cascade or a new provider.
  const canEnable = allowed.includes('parallel')
  const canDisable = allowed.includes('cascade')
  const candidate = primary === 'cascade' && canEnable && (optedIn || !canDisable)
  const engine = enginePreset(primary, candidate)
  const adjustable = candidate && d.hybridBudgetMs !== 0
  const arbitrationMs = adjustable ? +ms : (d.arbitrationMs ?? 350)
  const invalid =
    adjustable && (!ms || !Number.isInteger(arbitrationMs) || arbitrationMs < 0 || arbitrationMs > 2000)
  const changed = engine !== d.engine || arbitrationMs !== (d.arbitrationMs ?? 350)
  return (
    <details className="sd-engine">
      <summary>{tr('调整语音路径')}</summary>
      <div>
        <label>
          {tr('主引擎')}
          <select
            value={primary}
            disabled={disabled || options.length < 2}
            onChange={(e) => choose(e.target.value as VoicePrimary)}
          >
            {options.map((v) => (
              <option key={v} value={v}>
                {tr(engines[v])}
              </option>
            ))}
          </select>
        </label>
        {primary === 'cascade' && (
          <label className="sd-candidate">
            <input
              type="checkbox"
              role="switch"
              aria-describedby={hint}
              checked={candidate}
              disabled={disabled || !canEnable || !canDisable}
              onChange={(e) => toggle(e.target.checked)}
            />
            {tr('实时问候候选')}
          </label>
        )}
        {adjustable && (
          <label>
            {tr('仲裁等待')} · ms
            <input
              type="number"
              min={0}
              max={2000}
              step={1}
              value={ms}
              aria-invalid={invalid}
              disabled={disabled}
              onChange={(e) => wait(e.target.value)}
            />
          </label>
        )}
        <button
          className="btn sm"
          disabled={disabled || invalid || !changed || !allowed.includes(engine)}
          onClick={() => apply({ action: 'configure', primary, greetingCandidate: candidate, arbitrationMs })}
        >
          {tr('应用到此终端')}
        </button>
      </div>
      <small id={hint}>
        {primary === 'cascade' && !canEnable && tr('此终端未授权问候候选。')}
        {adjustable && !canDisable && tr('部署仅允许开启问候候选的级联。')}
        {engine !== d.engine && (engine === 'realtime' || adjustable) && (
          <>
            {remote(d)} · {tr('实时模型历史消息上限')} {voiceHistoryLimit(d, engine)} ·{' '}
          </>
        )}
        {(engine !== d.engine || engine === 'cascade') && tr(routeHint(d, engine))}{' '}
        {adjustable && tr('工作区识别出合规问候后才开始计时。设置通话背景需先关闭候选。')}{' '}
        {tr('重启后恢复部署配置。')}
      </small>
      {invalid && <small role="alert">{tr('仲裁等待须为 0 至 2000 毫秒的整数。')}</small>}
    </details>
  )
}
