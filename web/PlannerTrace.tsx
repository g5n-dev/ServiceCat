import { useEffect, useRef, useState } from 'react'
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Download,
  History,
  Pause,
  Play,
  RotateCcw,
  Waypoints,
} from 'lucide-react'
import {
  plannerChannels,
  plannerNodes,
  plannerReasons,
  plannerStates,
  workerNames,
  readKey,
  type PlannedRead,
  type PlannerStep,
} from '../planning'
import { useT } from './i18n'
import { format, type PageProps } from './ui'
import { openPlannerTrace, openVoicePath, useVisitState } from './navigation'
import { nodeIcons, phaseLabels, PlannerGraph, stepLabel } from './PlannerGraph'
import { plannerReport, type PlannerRun } from './plannerHistory'
import { download } from './OperationControls'
import { RangeInput } from './RangeInput'

type Props = Pick<PageProps, 'state' | 'go'>
function readName(read: PlannedRead, tr: ReturnType<typeof useT>) {
  const n = read.subject || read.part
  return tr(workerNames[read.tool]) + (n ? ' · ' + tr(read.subject ? '订单序号' : '分问序号') + ' ' + n : '')
}
export function RunBrowser({ rows, active }: { rows: PlannerRun[]; active?: PlannerRun }) {
  const tr = useT()
  const [source, setSource] = useVisitState('planner.source', '')
  const [status, setStatus] = useVisitState('planner.status', '')
  const [q, search] = useVisitState('planner.search', '')
  const [page, setPage] = useVisitState('planner.page', 0)
  const matches = rows.filter(
    ({ trace, input, session }) =>
      (!source || trace.source === source) &&
      (!status || trace.status === status) &&
      [input.text, session.id, trace.profile.name].join(' ').toLowerCase().includes(q.trim().toLowerCase()),
  )
  const pages = Math.ceil(matches.length / 8)
  const current = Math.min(page, Math.max(0, pages - 1))
  return (
    <section className="panel pl-history" aria-label={tr('运行历史')}>
      <header className="pl-bar">
        <h2>
          <History size={17} />
          {tr('运行历史')} <small>{matches.length}</small>
        </h2>
        <input
          type="search"
          placeholder={tr('搜索目标、会话或规划名称')}
          aria-label={tr('搜索运行历史')}
          value={q}
          onChange={(e) => {
            search(e.target.value)
            setPage(0)
          }}
        />
        <select
          value={source}
          aria-label={tr('运行来源')}
          onChange={(e) => {
            setSource(e.target.value)
            setPage(0)
          }}
        >
          <option value="">{tr('全部来源')}</option>
          <option value="studio">{tr('独立试跑')}</option>
          <option value="conversation">{tr('真实对话')}</option>
        </select>
        <select
          value={status}
          aria-label={tr('执行状态')}
          onChange={(e) => {
            setStatus(e.target.value)
            setPage(0)
          }}
        >
          <option value="">{tr('全部状态')}</option>
          {Object.entries(plannerStates).map(([key, label]) => (
            <option key={key} value={key}>
              {tr(label)}
            </option>
          ))}
        </select>
      </header>
      {!matches.length && <p className="pl-blank">{tr('没有匹配的运行记录')}</p>}
      {matches.slice(8 * current, 8 * current + 8).map((row) => {
        const { session, input, trace } = row
        const { profile } = trace
        return (
          <button
            key={session.id + input.id}
            className="pl-history-row"
            aria-pressed={row === active}
            onClick={() => openPlannerTrace(session.id, input.id, profile.id)}
          >
            <span>
              <b className="ellipsis">{input.text}</b>
              <small>
                {profile.name} · v{profile.version} ·{' '}
                {tr(trace.source === 'studio' ? '独立试跑' : '真实对话')}
              </small>
            </span>
            <time>{format(trace.start)}</time>
            <span className="pl-pill" data-status={trace.status}>
              {tr(plannerStates[trace.status])}
            </span>
            <ChevronRight size={15} />
          </button>
        )
      })}
      {pages > 1 && (
        <div className="pl-pages">
          <button
            className="icon-btn"
            aria-label={tr('上一页')}
            disabled={!current}
            onClick={() => setPage(current - 1)}
          >
            <ChevronLeft size={16} />
          </button>
          {current + 1} / {pages}
          <button
            className="icon-btn"
            aria-label={tr('下一页')}
            disabled={current >= pages - 1}
            onClick={() => setPage(current + 1)}
          >
            <ChevronRight size={16} />
          </button>
        </div>
      )}
    </section>
  )
}

function StepDetail({
  row,
  step,
  state,
  go,
  index,
}: Props & { row: PlannerRun; step: PlannerStep; index: number }) {
  const tr = useT()
  const { input, trace, session } = row
  const p = trace.profile
  const Icon = nodeIcons[step.node]
  const task = step.taskId
    ? state.tasks.find(
        (j) =>
          j.id === step.taskId &&
          j.sessionId === session.id &&
          session.intents.some((i) => i.id === j.intentId && i.messageId === input.id),
      )
    : undefined
  const model = step.modelId && trace.models.find((m) => m.id === step.modelId)
  const choice = new Set(step.reads?.map(readKey))
  return (
    <section className="panel pl-fields pl-step" aria-label={tr('步骤详情')}>
      <header>
        <span className="pl-symbol" data-node={step.node}>
          <Icon size={17} />
        </span>
        <h2>{tr(plannerNodes[step.node])}</h2>
        <small>
          {index + 1} / {trace.steps.length}
        </small>
      </header>
      <div className="pl-bar">
        <span className="pl-pill" data-status={step.status}>
          {tr(phaseLabels[step.status])}
        </span>
        <small>{step.round ? tr('批次') + ' ' + step.round : tr('准备阶段')}</small>
        <small>+{step.start} ms</small>
      </div>
      <strong>{tr(step.status === 'running' ? '运行中' : plannerReasons[step.reason])}</strong>
      <dl>
        <dt>{tr('步骤耗时')}</dt>
        <dd>{step.duration === undefined ? '—' : step.duration + ' ms'}</dd>
        {step.modelId && (
          <>
            <dt>{tr('调用模型')}</dt>
            <dd>{model ? model.name : step.modelId}</dd>
          </>
        )}
        {step.node === 'strategy' && (
          <>
            <dt>{tr('派发策略')}</dt>
            <dd>{p.strategy === 'mcts' ? 'MCTS × ' + p.iterations : tr('按优先级')}</dd>
            <dt>{tr('并行上限')}</dt>
            <dd>{trace.parallel}</dd>
          </>
        )}
        {step.node === 'goal' && (
          <>
            <dt>{tr('时间上限')}</dt>
            <dd>{trace.timeoutMs} ms</dd>
            <dt>{tr('查询上限')}</dt>
            <dd>{trace.limit}</dd>
          </>
        )}
        {step.node === 'replan' && (
          <>
            <dt>{tr('重规划上限')}</dt>
            <dd>{p.replans}</dd>
          </>
        )}
        {step.node === 'evaluate' && (
          <>
            <dt>{tr('核验方式')}</dt>
            <dd>{tr(p.verification === 'crosscheck' ? '交叉核验' : '校验回执')}</dd>
          </>
        )}
        {step.node === 'merge' && (
          <>
            <dt>{tr('回复格式')}</dt>
            <dd>{tr(p.format === 'sources' ? '标注来源' : '精简回复')}</dd>
          </>
        )}
      </dl>
      {step.modelIssue && step.modelIssue !== step.reason && <p>{tr(plannerReasons[step.modelIssue])}</p>}
      {step.scores?.length ? (
        <div className="pl-scores">
          <b>{tr('候选评分')}</b>
          <p>{tr('显示首步访问次数和模拟平均收益，高亮为实际派发项。')}</p>
          {step.scores.map((s) => (
            <div key={readKey(s)} className="pl-score" data-picked={choice.has(readKey(s))}>
              <span>{readName(s, tr)}</span>
              <small>
                {s.visits} × · {s.value.toFixed(3)}
              </small>
              <i style={{ width: Math.max(0, Math.min(1, s.value)) * 100 + '%' }} />
            </div>
          ))}
        </div>
      ) : (
        !!step.reads?.length && (
          <div className="pl-read-list">
            {step.reads.map((r, i) => (
              <span key={readKey(r)}>
                {readName(r, tr)}
                {step.verdicts?.[i] && <small>{tr(plannerReasons[step.verdicts[i]])}</small>}
              </span>
            ))}
          </div>
        )
      )}
      {step.taskId && (
        <div className="pl-task">
          <small>{tr('任务编号')}</small>
          <code>{step.taskId}</code>
          {task ? (
            <button className="pl-link" onClick={() => go('executions', task.id)}>
              {tr('核对任务回执')}
              <ArrowUpRight size={14} />
            </button>
          ) : (
            <small>{tr('当前快照没有关联任务')}</small>
          )}
        </div>
      )}
    </section>
  )
}

function RunSettings({ row }: { row: PlannerRun }) {
  const tr = useT()
  const { trace } = row
  const p = trace.profile
  const model = (id: string) => {
    if (!id) return tr('本地规则')
    const m = trace.models.find((m) => m.id === id)
    return m ? m.name + ' · ' + m.model : tr('模型已移除')
  }
  const budgets = (limit: number, parallel: number, ms: number) =>
    [tr('查询上限') + ' ' + limit, tr('并行') + ' ' + parallel, ms + ' ms'].join(' · ')
  const fields = [
    ['服务智能体', trace.hostName + ' · ' + tr(plannerChannels[p.channel])],
    ['规划模型', model(p.modelId)],
    ['评估模型', model(p.reviewerId)],
    ['工具顺序', p.tools.map((t) => tr(workerNames[t])).join(' → ')],
    ['派发策略', p.strategy === 'mcts' ? 'MCTS × ' + p.iterations : tr('按优先级')],
    ['核验方式', tr(p.verification === 'crosscheck' ? '交叉核验' : '校验回执')],
    ['配置编排', budgets(p.maxReads, p.parallel, p.timeoutMs)],
    ['实际生效', budgets(trace.limit, trace.parallel, trace.timeoutMs)],
    ['无法核实时', tr(plannerReasons[p.fallback])],
    ['回复格式', tr(p.format === 'sources' ? '标注来源' : '精简回复')],
    ...(p.instruction ? [['规划指令', p.instruction]] : []),
  ]
  return (
    <details className="pl-settings">
      <summary>
        {tr('运行时配置')} · v{p.version}
      </summary>
      <dl>
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt>{tr(label)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  )
}

export function PlannerTrace({
  state,
  go,
  row,
  interactive = true,
}: Props & { row: PlannerRun; interactive?: boolean }) {
  const tr = useT()
  const { session, input, trace } = row
  const profile = trace.profile
  const steps = trace.steps,
    last = steps.length - 1
  const requested = new URLSearchParams(location.hash.split('?')[1]).get('step')
  const initial = requested === null ? null : Number(requested)
  const [pinned, pin] = useState<number | null>(
    initial !== null && Number.isInteger(initial) && initial >= 0 && initial <= last ? initial : null,
  )
  const [playing, play] = useState(false)
  const detail = useRef<HTMLDivElement>(null)
  const index = Math.min(pinned ?? last, last)
  const step = steps[index]
  const answer = session.messages.find((m) => m.turnId === input.id && m.role === 'assistant')
  const calls = steps.filter((s) => s.taskId).length
  const feedback = steps.filter((s) => s.node === 'replan' && s.status === 'done').length
  const total = Math.max(1, trace.duration ?? step.start)
  const jump = (n: number, auto = false) => {
    if (!auto) play(false)
    pin(n)
    if (interactive) openPlannerTrace(session.id, input.id, profile.id, n, true)
  }
  const inspect = (n: number) => {
    jump(n)
    const bounds = detail.current?.getBoundingClientRect()
    if (bounds && (bounds.top < 0 || bounds.top > window.innerHeight - 180))
      detail.current?.scrollIntoView({ block: 'start' })
  }
  useEffect(() => {
    if (!playing) return
    if (index === last) {
      play(false)
      return
    }
    const handle = window.setTimeout(() => jump(index + 1, true), 900)
    return () => clearTimeout(handle)
  }, [playing, index, last])
  return (
    <div className="pl-run">
      <section className="panel pl-result" aria-label={tr('运行结果')}>
        <div className="pl-bar">
          <span className="pl-pill" data-status={trace.status}>
            {tr(plannerStates[trace.status])}
          </span>
          <b>
            {profile.name} · v{profile.version}
          </b>
          <small>
            {tr(trace.source === 'studio' ? '独立试跑' : '真实对话')} · {format(trace.start)}
          </small>
          <div className="pl-flex" />
          <button className="pl-link" onClick={() => openVoicePath(session.id, input.id)}>
            <Waypoints size={15} />
            {tr('运行链路图')}
          </button>
          <button
            className="pl-link"
            onClick={() => download(plannerReport(trace), 'servicecat-planner-run')}
          >
            <Download size={15} />
            {tr('导出脱敏摘要')}
          </button>
        </div>
        <p className="pl-goal">{input.text}</p>
        {trace.status !== 'bypassed' && answer && !answer.streaming && (
          <p className="pl-answer">{answer.text}</p>
        )}
        <div className="pl-counts">
          <span>
            <Clock3 size={14} />
            {trace.duration === undefined ? tr('运行中') : trace.duration + ' ms'}
          </span>
          <span>
            {tr('工具执行')} {calls} / {trace.limit}
          </span>
          <span>
            {tr('重规划')} {feedback} / {profile.replans}
          </span>
          <span>
            {tr('步骤')} {steps.length}
          </span>
        </div>
        <RunSettings row={row} />
      </section>
      <div className="pl-layout">
        <div className="pl-left">
          <section className="panel pl-player" aria-label={tr('步骤回放')}>
            <div className="pl-bar">
              <button
                className="icon-btn"
                aria-label={tr('重新回放')}
                disabled={!last}
                onClick={() => jump(0)}
              >
                <RotateCcw size={15} />
              </button>
              <button
                className="icon-btn"
                aria-label={tr('上一步')}
                disabled={!index}
                onClick={() => jump(index - 1)}
              >
                <ChevronLeft size={17} />
              </button>
              <button
                className="btn sm primary"
                disabled={!last}
                onClick={(e) => {
                  if (index === last) jump(0)
                  if (!playing) e.currentTarget.closest('.pl-left')?.scrollIntoView({ block: 'start' })
                  play(!playing)
                }}
              >
                {playing ? <Pause size={14} /> : <Play size={14} />}
                {tr(playing ? '暂停回放' : '回放链路')}
              </button>
              <button
                className="icon-btn"
                aria-label={tr('下一步')}
                disabled={index === last}
                onClick={() => jump(index + 1)}
              >
                <ChevronRight size={17} />
              </button>
              <span>
                {index + 1} / {steps.length}
              </span>
              <RangeInput
                min={1}
                max={Math.max(1, steps.length)}
                value={index + 1}
                disabled={!last}
                aria-label={tr('回放位置')}
                aria-valuetext={tr(stepLabel(step))}
                onChange={(e) => jump(e.target.valueAsNumber - 1)}
              />
            </div>
          </section>
          <PlannerGraph
            state={state}
            profile={profile}
            selected={step.node}
            select={(node) => {
              const at = steps.findLastIndex((s) => s.node === node)
              if (at >= 0) inspect(at)
            }}
            trace={trace}
            cursor={index}
          />
        </div>
        <div className="pl-inspector" ref={detail}>
          <StepDetail {...{ state, go, row, step, index }} />
        </div>
      </div>
      <section className="panel pl-sequence" aria-label={tr('逐步时间线')}>
        <header>
          <h2>{tr('逐步时间线')}</h2>
          <small>{tr('相同批次内的工具可以并行，耗时不可相加。')}</small>
        </header>
        {steps.map((s, i) => {
          const Icon = nodeIcons[s.node]
          const x = Math.min(98, (s.start / total) * 100)
          return (
            <button
              className="pl-time"
              key={i}
              aria-pressed={index === i}
              data-status={s.status}
              onClick={() => inspect(i)}
            >
              <span className="pl-num">{String(i + 1).padStart(2, '0')}</span>
              <span className="pl-time-prefix">
                <Icon size={14} />
                {tr(stepLabel(s))}
              </span>
              <span className="ellipsis">
                {tr(s.status === 'running' ? '运行中' : plannerReasons[s.reason])}
              </span>
              <span className="pl-track">
                <i
                  style={{
                    left: x + '%',
                    width: Math.min(100 - x, Math.max(2, ((s.duration ?? 0) / total) * 100)) + '%',
                  }}
                />
              </span>
              <small>{s.duration === undefined ? '—' : s.duration + ' ms'}</small>
            </button>
          )
        })}
      </section>
    </div>
  )
}
