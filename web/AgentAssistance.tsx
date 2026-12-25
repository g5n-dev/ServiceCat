import { useId, useState } from 'react'
import { ChevronDown, ShieldCheck } from 'lucide-react'
import { maxMemoryDays, maxReads, noAssistance, type Assistance } from '../agentPolicy'
import type { Agent } from '../shared'
import { Toggle } from './StudioControls'
import { useT } from './i18n'
import './agent-assistance.css'

export function AgentAssistance({
  agent,
  admin,
  hasModel,
  onChange,
}: {
  agent: Agent
  admin: boolean
  hasModel: boolean
  onChange: (next: Assistance) => void
}) {
  const tr = useT()
  const id = useId()
  const [expanded, setExpanded] = useState(false)
  const value = agent.assistance ?? noAssistance
  const count = Object.values(value).filter(Boolean).length
  const change = (patch: Partial<Assistance>) => onChange({ ...value, ...patch })
  const inactive = !hasModel || agent.flowId || agent.modelRoute || agent.topic?.enabled
  return (
    <div className="agent-assist">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={() => setExpanded(!expanded)}
      >
        <ShieldCheck size={17} aria-hidden />
        {tr('辅助策略')}
        <span className={count ? 'tag green' : 'tag'}>
          {count ? tr('已启用') + ' ' + count + ' / 4' : tr('未开启')}
        </span>
        <ChevronDown size={16} aria-hidden />
      </button>
      {expanded && (
        <section id={id} aria-label={tr('辅助策略')}>
          {!admin && <p className="st-muted">{tr('仅管理员可更改智能体辅助策略及其授权。')}</p>}
          <div className="assist-pair">
            <label className="field">
              {tr('每轮只读查询上限')}
              <select
                disabled={!admin}
                value={value.readLimit}
                aria-describedby={id + '-reads'}
                onChange={(e) => change({ readLimit: Number(e.target.value) })}
              >
                {Array.from({ length: maxReads + 1 }, (_, n) => (
                  <option key={n} value={n}>
                    {n === 5 ? n + ' · ' + tr('批量查单参考值') : n || tr('未开启')}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {tr('回复偏好保留天数')}
              <select
                disabled={!admin}
                value={value.memoryDays}
                aria-describedby={id + '-memory'}
                onChange={(e) => change({ memoryDays: Number(e.target.value) })}
              >
                {Array.from({ length: maxMemoryDays + 1 }, (_, n) => (
                  <option key={n} value={n}>
                    {n || tr('未开启')}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="st-muted" id={id + '-reads'}>
            {tr(
              '规则未命中时，模型可选择已授权的内置查询。查订单和物流须提供本轮订单号。并行路由、绑定流程、主题约束和沙盒均停用此查询。',
            )}
            <p>
              {tr(
                '批量查单参考值 5 来自 τ² 零售查单轨迹。优先覆盖完整任务，覆盖相同时选择模型请求更少的上限。',
              )}
            </p>
            {!!value.readLimit && !!inactive && (
              <strong role="status">{tr('当前配置不满足查询条件，请核对对话模型、流程和主题。')}</strong>
            )}
          </div>
          <p className="st-muted" id={id + '-memory'}>
            {tr('同一客户可对该智能体说「记住我喜欢简短回答」或「忘记我的偏好」。')}
          </p>
          <div>
            <Toggle
              checked={value.feedback}
              disabled={!admin}
              describedBy={id + '-feedback'}
              onChange={(feedback) => change({ feedback })}
            >
              {tr('从已关闭案例学习')}
            </Toggle>
            <p className="st-muted" id={id + '-feedback'}>
              {tr('仅复用不同订单中一致的查单或物流纠错结果。')}
            </p>
          </div>
          <div>
            <Toggle
              checked={value.strictFacts}
              disabled={!admin}
              describedBy={id + '-facts'}
              onChange={(strictFacts) => change({ strictFacts })}
            >
              {tr('严格事实核验')}
            </Toggle>
            <p className="st-muted" id={id + '-facts'}>
              {tr('按完整语句核对模型回复中的业务事实，可能延后首次出声。')}
            </p>
          </div>
        </section>
      )}
    </div>
  )
}
