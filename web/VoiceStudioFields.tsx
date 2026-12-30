import { openPlanner } from './navigation'
import { ArrowUpRight, ChevronDown, ListFilter } from 'lucide-react'
import { defaultClarification } from '../clarification'
import {
  cueGroups,
  cueIds,
  defaultOrchestration,
  validReflexTimeout,
  voiceCues,
  type VoiceOrchestration,
  type VoiceTone,
} from '../voiceOrchestration'
import type { Agent } from '../shared'
import { useT } from './i18n'
import type { PageProps } from './ui'
import { voiceNodes, type VoiceNode } from './VoiceGraph'

export type VoiceForm = { agent: Agent; config: VoiceOrchestration; enabled: boolean }

function Cues({
  config,
  set,
  locked,
}: {
  config: VoiceOrchestration
  set: (patch: Partial<VoiceOrchestration>) => void
  locked: boolean
}) {
  const tr = useT()
  const enabled = new Set(config.signals)
  return (
    <details className="vs-cues">
      <summary>
        <ListFilter size={15} />
        {tr('接话信号')}
        <b>
          {enabled.size} / {voiceCues.length}
        </b>
        <ChevronDown size={15} />
      </summary>
      <p>{tr('按文本线索判断，先匹配安抚，再看催促、理解和倾听。关闭的信号不参与本地判断。')}</p>
      <button
        className="vs-link"
        disabled={locked || enabled.size === cueIds.length}
        onClick={() => set({ signals: cueIds })}
      >
        {tr('全部启用')}
      </button>
      {(Object.keys(cueGroups) as VoiceTone[]).map((group) => {
        const members = voiceCues.filter((cue) => cue[2] === group)
        const all = members.every(([id]) => enabled.has(id))
        return (
          <fieldset key={group} disabled={locked}>
            <legend>
              {tr(cueGroups[group])}
              <button
                className="vs-link"
                disabled={locked}
                onClick={() =>
                  set({
                    signals: cueIds.filter((id) =>
                      members.some(([key]) => id === key) ? !all : enabled.has(id),
                    ),
                  })
                }
              >
                {tr(all ? '关闭本组' : '启用本组')}
              </button>
            </legend>
            {members.map(([id, name]) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={enabled.has(id)}
                  onChange={(e) =>
                    set({
                      signals: cueIds.filter((key) => (key === id ? e.target.checked : enabled.has(key))),
                    })
                  }
                />
                {tr(name)}
              </label>
            ))}
          </fieldset>
        )
      })}
    </details>
  )
}

export function VoiceStudioFields({
  state,
  go,
  form,
  selected,
  patch,
  locked,
}: Pick<PageProps, 'state' | 'go'> & {
  form: VoiceForm
  selected: VoiceNode
  patch: (patch: Partial<VoiceForm>) => void
  locked: boolean
}) {
  const tr = useT()
  const { agent, config, enabled } = form
  const [name, Icon] = voiceNodes[selected]
  const muted = locked || !enabled
  const set = (data: Partial<VoiceOrchestration>) => patch({ config: { ...config, ...data } })
  const update = (data: Partial<Agent>) => patch({ agent: { ...agent, ...data } })
  const clarification = agent.clarification ?? defaultClarification
  const chats = state.models.filter((m) => m.kind === 'chat')
  const asr = state.models.find((m) => m.kind === 'asr' && m.active)
  const tts = state.models.find((m) => m.kind === 'tts' && m.active)
  const link = (label: string, ...args: Parameters<typeof go>) => (
    <button className="vs-link" onClick={() => go(...args)}>
      {tr(label)}
      <ArrowUpRight size={14} />
    </button>
  )
  function number(key: 'delayMs' | 'timeoutMs' | 'historyLimit', label: string, min: number, max: number) {
    return (
      <label className="field">
        {tr(label)}
        <input
          type="number"
          step={1}
          min={min}
          max={max}
          disabled={muted}
          value={Number.isFinite(config[key]) ? config[key] : ''}
          onChange={(e) => set({ [key]: e.target.valueAsNumber })}
        />
      </label>
    )
  }
  function choices(key: 'trigger' | 'style' | 'fallback' | 'delivery', label: string, items: string[][]) {
    return (
      <label className="field">
        {tr(label)}
        <select disabled={muted} value={config[key]} onChange={(e) => set({ [key]: e.target.value })}>
          {items.map(([value, title]) => (
            <option key={value} value={value}>
              {tr(title)}
            </option>
          ))}
        </select>
      </label>
    )
  }
  return (
    <section className="panel vs-box" aria-label={tr('节点配置')} data-selected={selected}>
      <header>
        <Icon size={17} />
        <h2>{tr(name)}</h2>
        <small>{tr('节点配置')}</small>
      </header>
      {muted && !locked && !['input', 'business', 'planner'].includes(selected) && (
        <p className="vs-callout">{tr('开启双路协作后可编辑此节点。')}</p>
      )}
      {selected === 'input' && (
        <>
          <p>
            {tr('工作区 ASR')} · <b>{asr?.name || tr('浏览器识别')}</b>　{tr('打断策略')} ·{' '}
            {tr(
              state.interruption.mode === 'immediate'
                ? '立即打断'
                : state.interruption.mode === 'semantic'
                  ? '语义打断'
                  : '不打断',
            )}
          </p>
          <label className="field">
            {tr('最低识别置信度')}
            <input
              type="number"
              min={0}
              max={1}
              step={0.01}
              disabled={locked}
              value={Number.isFinite(clarification.minConfidence) ? clarification.minConfidence : ''}
              onChange={(e) =>
                update({ clarification: { ...clarification, minConfidence: e.target.valueAsNumber } })
              }
            />
          </label>
          <p>{tr('低置信度或转写冲突时先澄清，不启动双路。阈值与该智能体的消歧话术共用。')}</p>
          <div className="vs-links">
            {link('语音识别', 'models', undefined, 'asr')}
            {link('打断策略', 'voice', undefined, 'interruptions')}
          </div>
        </>
      )}
      {selected === 'context' && (
        <>
          {number('historyLimit', '规划层历史消息数', 0, 15)}
          <p>
            {tr(
              '反射层只读脱敏后的当前话语，最多 512 个字符。规划层额外接收系统提示、允许的知识与最近历史。设为 0 时不带历史。',
            )}
          </p>
          <p>{tr('原有过滤、人工接管边界和事实核验继续生效。')}</p>
          <div className="vs-links">
            {link('角色与知识', 'agents', agent.id)}
            {link('知识管理', 'knowledge')}
          </div>
        </>
      )}
      {selected === 'reflex' && (
        <>
          <div className="vs-fields">
            <label className="field">
              {tr('反射模型')}
              <select
                value={config.reflexModelId}
                disabled={muted}
                onChange={(e) =>
                  set({
                    reflexModelId: e.target.value,
                    ...(!e.target.value &&
                      !validReflexTimeout(config.timeoutMs) && {
                        timeoutMs: agent.voiceOrchestration?.timeoutMs ?? defaultOrchestration.timeoutMs,
                      }),
                  })
                }
              >
                <option value="">{tr('本地信号判断')}</option>
                {chats.map((m) => (
                  <option
                    key={m.id}
                    value={m.id}
                    disabled={agent.modelId === m.id || agent.modelRoute?.alternatives.includes(m.id)}
                  >
                    {m.name} · {m.model}
                  </option>
                ))}
              </select>
            </label>
            {choices('trigger', '接话条件', [
              ['matched', '仅命中信号时'],
              ['all', '所有合格语音轮次'],
            ])}
            {choices('style', '接话语气', [
              ['warm', '自然安抚'],
              ['brief', '简洁回应'],
            ])}
            {config.reflexModelId && number('timeoutMs', '反射超时（毫秒）', 50, 3000)}
          </div>
          <p>
            {tr(
              config.reflexModelId
                ? '外部模型只对本轮脱敏文本分类，可能单独计费。只播报预设短句。'
                : '在本地匹配文本信号，不额外调用模型。只播报预设短句。',
            )}
          </p>
          {enabled && config.reflexModelId && (
            <p className="vs-callout">{tr('电话和数字人仿真选择“实际调用”时也会请求模型。')}</p>
          )}
          <Cues config={config} set={set} locked={muted} />
          {chats.length < 2 && link('接入对话模型', 'models', undefined, 'chat')}
        </>
      )}
      {selected === 'planner' && (
        <>
          <label className="field">
            {tr('规划主模型')}
            <select
              value={agent.modelId}
              disabled={locked}
              onChange={(e) => update({ modelId: e.target.value })}
            >
              <option value="" disabled={enabled || !!agent.modelRoute}>
                {tr(enabled ? '请选择主模型' : '跟随默认')}
              </option>
              {chats.map((m) => (
                <option
                  key={m.id}
                  value={m.id}
                  disabled={
                    (enabled && config.reflexModelId === m.id) ||
                    agent.modelRoute?.alternatives.includes(m.id)
                  }
                >
                  {m.name} · {m.model}
                </option>
              ))}
            </select>
          </label>
          <p>
            {tr('主模型与智能体基础配置共用，修改会影响其他渠道。需要业务操作时，按意图和审批策略执行。')}
          </p>
          {agent.modelRoute && (
            <p>
              {tr('规划层保留原有竞速')} ·{' '}
              {agent.modelRoute.alternatives
                .map((id) => chats.find((m) => m.id === id)?.name ?? id)
                .join(' / ')}{' '}
              · {agent.modelRoute.preferMs} ms
            </p>
          )}
          <div className="vs-links">
            {link('接入对话模型', 'models', undefined, 'chat')}
            {link('多模型路由', 'agents', agent.id)}
            <button className="vs-link" onClick={() => openPlanner(state, agent.id, true)}>
              {tr('规划 Agent 编排')}
              <ArrowUpRight size={14} />
            </button>
          </div>
        </>
      )}
      {selected === 'business' && (
        <>
          <label className="field">
            {tr('编排流程')}
            <select
              value={agent.flowId ?? ''}
              disabled={locked}
              onChange={(e) => update({ flowId: e.target.value })}
            >
              <option value="">{tr('意图自动路由')}</option>
              {state.flows.map((f) => (
                <option value={f.id} key={f.id}>
                  {f.name}
                  {!f.enabled && tr('（已停用）')}
                </option>
              ))}
            </select>
          </label>
          <p>{tr('流程与智能体共用。工具、审批、转人工和待补充请求独立处理，反射层没有执行权限。')}</p>
          <div className="vs-tags">
            {agent.capabilityIds.map((id) => (
              <span key={id}>{state.capabilities.find((c) => c.id === id)?.name ?? id}</span>
            ))}
          </div>
          <div className="vs-links">
            {link('流程编排', 'flow', agent.flowId)}
            {link('能力授权', 'agents', agent.id)}
            {link('策略配置', 'policies')}
          </div>
        </>
      )}
      {selected === 'merge' && (
        <>
          <div className="vs-fields">
            {number('delayMs', '接话等待（毫秒）', 0, 2000)}
            {choices('fallback', '反射层超时或失败', [
              ['local', '退回本地判断'],
              ['skip', '跳过接话'],
            ])}
          </div>
          <p>
            {tr(
              '两路同时启动。等待结束时已有分类且正式回答尚未到达，才插入一句接话。正式回答先到就取消接话。',
            )}
          </p>
          <p>{tr('反射层超时从发起请求算起。接话不会延长规划层的等待时间。')}</p>
          {!config.reflexModelId && <p>{tr('当前使用本地判断，回退策略只在启用反射模型时生效。')}</p>}
        </>
      )}
      {selected === 'output' && (
        <>
          {choices('delivery', '播报方式', [
            ['early', '先播接话，再补余文'],
            ['final', '合并后整句播报'],
          ])}
          <p>
            {tr('工作区 TTS')} · <b>{tts?.name || tr('浏览器朗读')}</b>
            {tts?.voice && ' · ' + tts.voice}
          </p>
          <p>{tr('提前播报需要开启自动朗读，外接终端还需支持增量交付。端到端原声沿用设备路径。')}</p>
          {enabled && tts && config.delivery === 'early' && (
            <p className="vs-callout">
              {tr(
                '接话播放期间会提前合成已提交的回答首段。中途打断会取消待播音频，已发出的合成请求可能计费。',
              )}
            </p>
          )}
          {link('语音合成', 'models', undefined, 'tts')}
        </>
      )}
    </section>
  )
}
