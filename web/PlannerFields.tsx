import { ArrowDown, ArrowUp, ArrowUpRight, ChevronLeft, ChevronRight, ShieldCheck } from 'lucide-react'
import {
  plannerChannels,
  plannerNodes,
  plannerTools,
  workerNames,
  type PlannerNode,
  type PlanningAgent,
} from '../planning'
import { nodeIcons, nodeKeys } from './PlannerGraph'
import { useT } from './i18n'
import type { PageProps } from './ui'
import { RangeInput } from './RangeInput'

const guidance: Record<PlannerNode, string> = {
  goal: '在工作台单独试跑，或让规划 Agent 接管指定渠道的只读问题。',
  decompose: '按当前问题拆成独立查询。可让对话模型为任务排序，订单号只取自本轮输入。',
  strategy: '树搜索在预算内推演查询顺序。推演不调用模型或工具。',
  execute: '勾选可用工具。上下移动调整优先级，只能使用服务智能体已获授权的能力。',
  evaluate: '交叉核验会在物流缺少在途信息时，尝试用订单状态核实。',
  replan: '核验未通过时，尝试替代查询或调整剩余任务的顺序。相同查询只派发一次。',
  merge: '只汇合核实过的结果，未解决的部分会提示用户。建议转人工不会自动转接。',
}
type Props = Pick<PageProps, 'state' | 'go'> & {
  profile: PlanningAgent
  node: PlannerNode
  patch: (data: Partial<PlanningAgent>) => void
  select: (node: PlannerNode) => void
  locked: boolean
}
export function PlannerFields({ profile: p, state, go, node, patch, select, locked }: Props) {
  const tr = useT()
  const i = nodeKeys.indexOf(node)
  const Icon = nodeIcons[node]
  const host = state.agents.find((a) => a.id === p.agentId)
  const models = state.models.filter((m) => m.kind === 'chat')
  const model = (label: string, key: 'modelId' | 'reviewerId') => (
    <label className="field">
      {tr(label)}
      <select
        aria-label={tr(label)}
        value={p[key]}
        onChange={(e) => {
          const id = e.target.value
          patch({ [key]: id, ...(!id && key === 'modelId' && { instruction: '' }) })
        }}
      >
        <option value="">{tr('本地规则')}</option>
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name} · {m.model}
          </option>
        ))}
      </select>
    </label>
  )
  function slider(
    label: string,
    key: 'maxReads' | 'parallel' | 'iterations' | 'replans' | 'timeoutMs',
    min: number,
    max: number,
    step = 1,
  ) {
    const text = key === 'timeoutMs' ? p[key] / 1000 + ' s' : String(p[key])
    return (
      <label className="pl-range">
        <span>
          {tr(label)}
          <output>{text}</output>
        </span>
        <RangeInput
          aria-label={tr(label)}
          aria-valuetext={text}
          min={min}
          max={max}
          step={step}
          value={p[key]}
          disabled={locked}
          onChange={(e) => {
            const value = e.target.valueAsNumber
            patch({ [key]: value, ...(key === 'maxReads' && value < p.parallel && { parallel: value }) })
          }}
        />
      </label>
    )
  }
  function move(pos: number, to: number) {
    const tools = p.tools.slice()
    tools.splice(to, 0, ...tools.splice(pos, 1))
    patch({ tools })
  }
  return (
    <section className="pl-fields panel" aria-label={tr('节点设置')}>
      <header>
        <span className="pl-symbol" data-node={node}>
          <Icon size={17} />
        </span>
        <h2>{tr(plannerNodes[node])}</h2>
        <small>{i + 1} / 7</small>
        <button
          className="icon-btn"
          disabled={!i}
          aria-label={tr('上一节点')}
          onClick={() => select(nodeKeys[i - 1])}
        >
          <ChevronLeft size={16} />
        </button>
        <button
          className="icon-btn"
          disabled={i === 6}
          aria-label={tr('下一节点')}
          onClick={() => select(nodeKeys[i + 1])}
        >
          <ChevronRight size={16} />
        </button>
      </header>
      <p>{tr(guidance[node])}</p>
      <fieldset className="pl-form" disabled={locked}>
        {node === 'goal' && (
          <>
            <label className="field">
              {tr('规划名称')}
              <input value={p.name} maxLength={60} onChange={(e) => patch({ name: e.target.value })} />
            </label>
            <label className="field">
              {tr('服务智能体')}
              <select
                aria-label={tr('服务智能体')}
                value={p.agentId}
                onChange={(e) => patch({ agentId: e.target.value, channel: 'manual' })}
              >
                {!host && <option value="">{tr('请选择服务智能体')}</option>}
                {state.agents.map((a) => (
                  <option key={a.id} value={a.id} disabled={!a.enabled}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {tr('接入范围')}
              <select
                aria-label={tr('接入范围')}
                value={p.channel}
                onChange={(e) => patch({ channel: e.target.value as PlanningAgent['channel'] })}
              >
                {Object.entries(plannerChannels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {tr(label)}
                  </option>
                ))}
              </select>
            </label>
            <p className="pl-hint">
              <ShieldCheck size={15} />
              {tr(
                p.channel === 'manual'
                  ? '试跑不会接管客户对话。'
                  : '保存后对新话轮生效。写操作和人工接管仍走原流程。',
              )}
            </p>
          </>
        )}
        {node === 'decompose' && (
          <>
            {model('规划模型', 'modelId')}
            {p.modelId && (
              <label className="field">
                {tr('规划指令')}
                <textarea
                  rows={4}
                  maxLength={600}
                  placeholder={tr('例如，优先核实配送进度')}
                  value={p.instruction}
                  onChange={(e) => patch({ instruction: e.target.value })}
                />
              </label>
            )}
            <p className="pl-hint">
              {tr(
                p.modelId
                  ? '仅发送脱敏问题和候选任务，可能产生模型费用。'
                  : '本地拆解使用业务意图规则，不发起模型请求。',
              )}
            </p>
          </>
        )}
        {node === 'strategy' && (
          <>
            <label className="field">
              {tr('派发策略')}
              <select
                aria-label={tr('派发策略')}
                value={p.strategy}
                onChange={(e) => patch({ strategy: e.target.value as PlanningAgent['strategy'] })}
              >
                <option value="mcts">{tr('蒙特卡洛树搜索')} · MCTS</option>
                <option value="priority">{tr('按优先级')}</option>
              </select>
            </label>
            {p.strategy === 'mcts' && slider('推演次数', 'iterations', 16, 128, 8)}
            {slider('查询上限', 'maxReads', 1, 6)}
            {slider('时间上限', 'timeoutMs', 500, 30000, 500)}
            <p>{tr('实际预算还受工作区策略和服务智能体读取上限约束。')}</p>
          </>
        )}
        {node === 'execute' && (
          <>
            <div className="pl-workers">
              {[...p.tools, ...plannerTools.filter((k) => !p.tools.includes(k))].map((key, i) => {
                const name = tr(workerNames[key]),
                  checked = p.tools.includes(key)
                const available =
                  host?.capabilityIds.includes(key) &&
                  state.capabilities.some(
                    (c) => c.id === key && c.enabled && c.kind === 'builtin' && c.risk === 'low',
                  )
                return (
                  <div key={key} className="pl-worker">
                    <label>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!available && !checked}
                        onChange={() =>
                          patch({ tools: checked ? p.tools.filter((k) => k !== key) : [...p.tools, key] })
                        }
                      />
                      <span>
                        {name}
                        <small>{available ? key : tr('未授权')}</small>
                      </span>
                    </label>
                    {checked && (
                      <>
                        <button
                          className="icon-btn"
                          aria-label={tr('上移') + ' ' + name}
                          disabled={!i}
                          onClick={() => move(i, i - 1)}
                        >
                          <ArrowUp size={15} />
                        </button>
                        <button
                          className="icon-btn"
                          aria-label={tr('下移') + ' ' + name}
                          disabled={i === p.tools.length - 1}
                          onClick={() => move(i, i + 1)}
                        >
                          <ArrowDown size={15} />
                        </button>
                      </>
                    )}
                  </div>
                )
              })}
            </div>
            {slider('并行查询数', 'parallel', 1, Math.min(3, p.maxReads))}
          </>
        )}
        {node === 'evaluate' && (
          <>
            <label className="field">
              {tr('核验方式')}
              <select
                aria-label={tr('核验方式')}
                value={p.verification}
                onChange={(e) => patch({ verification: e.target.value as PlanningAgent['verification'] })}
              >
                <option value="crosscheck">{tr('交叉核验')}</option>
                <option value="receipt">{tr('校验回执')}</option>
              </select>
            </label>
            {model('评估模型', 'reviewerId')}
            <p className="pl-hint">{tr('评估模型可要求复核，不能覆盖本地校验或改写业务结果。')}</p>
          </>
        )}
        {node === 'replan' && (
          <>
            {slider('重规划上限', 'replans', 0, 3)}
            <p className="pl-hint">
              {tr(
                !p.replans
                  ? '重规划已关闭。'
                  : p.tools.includes('order.query') && p.tools.includes('logistics.query')
                    ? '物流缺少有效信息时，可追加同一订单的状态查询。'
                    : '可重新排列余下任务，替代查询需要同时授权订单和物流。',
              )}
            </p>
            <label className="field">
              {tr('无法核实时')}
              <select
                aria-label={tr('无法核实时')}
                value={p.fallback}
                onChange={(e) => patch({ fallback: e.target.value as PlanningAgent['fallback'] })}
              >
                <option value="clarify">{tr('建议补充查询信息')}</option>
                <option value="human">{tr('建议转人工核实')}</option>
              </select>
            </label>
          </>
        )}
        {node === 'merge' && (
          <>
            <label className="field">
              {tr('回复格式')}
              <select
                aria-label={tr('回复格式')}
                value={p.format}
                onChange={(e) => patch({ format: e.target.value as PlanningAgent['format'] })}
              >
                <option value="sources">{tr('标注来源')}</option>
                <option value="concise">{tr('精简回复')}</option>
              </select>
            </label>
            <div className="pl-hint">
              <b>{tr('格式示例')}</b>
              <p>
                {p.format === 'sources' && tr('订单查询') + ' · '}
                {tr('当前状态为「未发货」。')}
              </p>
            </div>
          </>
        )}
      </fieldset>
      {host && node === 'goal' && (
        <button className="pl-link" onClick={() => go('agents', p.agentId, 'orchestration')}>
          {tr('语音编排')}
          <ArrowUpRight size={14} />
        </button>
      )}
      {['decompose', 'evaluate'].includes(node) && (
        <button className="pl-link" onClick={() => go('models', undefined, 'chat')}>
          {tr('接入对话模型')}
          <ArrowUpRight size={14} />
        </button>
      )}
      {node === 'execute' && (
        <button className="pl-link" onClick={() => go('agents', p.agentId)}>
          {tr('查看智能体权限')}
          <ArrowUpRight size={14} />
        </button>
      )}
    </section>
  )
}
