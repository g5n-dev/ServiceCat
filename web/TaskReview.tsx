import { ButtonGroup } from './ButtonGroup'
import { useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, CircleHelp, Crosshair, Plus, Trash2, X } from 'lucide-react'
import type { TaskEvidence, TaskVerdict, TrainingTask, TrainingInput } from '../training'
import { prepareTask } from '../trainingTask'
import type { Turn } from '../turns'
import { useT } from './i18n'
import { Status } from './ui'
import './task-review.css'

const presets = ['已解决', '已转人工', '待跟进', '未解决']
const status = { pass: '通过', fail: '未通过', unknown: '未核实' }
function Judgment({ value }: { value: TaskVerdict }) {
  const tr = useT('taskReview')
  const Icon = value === 'pass' ? Check : value === 'fail' ? X : CircleHelp
  return (
    <span className="tq-judgment" data-verdict={value}>
      <Icon size={13} aria-hidden />
      {tr(status[value])}
    </span>
  )
}

function Trace({ evidence }: { evidence: TaskEvidence }) {
  const tr = useT('taskReview')
  return (
    <div className="tq-trace">
      <div className="ta-row">
        <b>{tr('实际工具轨迹')}</b>
        <Judgment value={evidence.tools} />
        <b>{tr('终态对照')}</b>
        <Judgment value={evidence.state} />
      </div>
      {evidence.turns.map((turn) => (
        <div className="tq-turn" key={turn.messageId}>
          <div className="ta-row">
            <b>
              {tr('轮次')} {turn.ordinal}
            </b>
            <span className="tq-time">Tvoice {turn.tvoiceMs === null ? '—' : turn.tvoiceMs + ' ms'}</span>
          </div>
          <div className="tq-jobs">
            {turn.tools.map((tool, i) => (
              <details key={tool.id}>
                <summary>
                  <span>
                    {i + 1}. {tool.capabilityId}
                  </span>{' '}
                  <Status value={tool.status} />
                </summary>
                <code>ID · {tool.id}</code>
              </details>
            ))}
            {!turn.tools.length && <small>{tr('未记录工具任务')}</small>}
          </div>
        </div>
      ))}
      <small>{tr('按原轮次和工具首次派发顺序核对。Tvoice 缺测显示为 —，不影响任务判定。')}</small>
    </div>
  )
}

function StatePicker({
  observed = false,
  value,
  change,
}: {
  observed?: boolean
  value: string
  change: (s: string) => void
}) {
  const tr = useT('taskReview')
  const [custom, edit] = useState(false)
  const writing = custom || (!!value && !presets.includes(value))
  const name = tr(observed ? '实际终态' : '预期终态')
  return (
    <ButtonGroup aria-label={name} className="tq-pick">
      <b>{name}</b>
      <div className="tq-options">
        {(observed ? ['', ...presets] : presets).map((option) => (
          <button
            type="button"
            key={option}
            aria-pressed={!writing && value === option}
            onClick={() => {
              edit(false)
              change(option)
            }}
          >
            {tr(option || '未核实')}
          </button>
        ))}
        <button type="button" aria-pressed={writing} onClick={() => edit(true)}>
          {tr('自定义')}
        </button>
      </div>
      {writing && (
        <input
          aria-label={tr('自定义') + name}
          value={value}
          maxLength={2000}
          required={!observed}
          placeholder={tr('填写终态描述')}
          onChange={(e) => change(e.currentTarget.value)}
        />
      )}
    </ButtonGroup>
  )
}

function ToolSequence({
  value,
  items,
  change,
}: {
  value: string[]
  items: string[]
  change: (tools: string[]) => void
}) {
  const tr = useT('taskReview')
  const [entry, set] = useState('')
  const seq = useRef<HTMLOListElement>(null)
  const tools = value.filter(Boolean)
  const full = tools.length >= 100
  function add(tool: string) {
    if (!full && tool.trim()) change([...tools, tool.trim()])
  }
  function submit() {
    add(entry)
    set('')
  }
  function move(index: number, offset: number) {
    const dest = index + offset
    if (dest < 0 || dest >= tools.length) return
    const next = [...tools]
    next.splice(dest, 0, ...next.splice(index, 1))
    change(next)
    const target = seq.current?.children[dest]
    const nextMove = tools[dest + offset] ? offset : -offset
    target?.querySelector<HTMLElement>('[data-move="' + nextMove + '"]')?.focus()
  }
  return (
    <div className="tq-tools">
      <div className="ta-row">
        <b>{tr('预期工具顺序')}</b>
        <button type="button" className="tq-choice" aria-pressed={!value.length} onClick={() => change([])}>
          {tr('无需工具')}
        </button>
        <small>{tr('按顺序点选，可重复添加。')}</small>
      </div>
      <div className="ta-row">
        {!!items.length && <small>{tr('意图候选')}</small>}
        {items.map((tool) => (
          <button key={tool} className="tq-choice" type="button" disabled={full} onClick={() => add(tool)}>
            <Plus size={13} aria-hidden />
            {tool}
          </button>
        ))}
        <div className="tq-entry">
          <input
            value={entry}
            aria-label={tr('自定义工具 ID')}
            placeholder={tr('自定义工具 ID')}
            maxLength={120}
            disabled={full}
            onChange={(e) => set(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                e.preventDefault()
                e.stopPropagation()
                if (!e.repeat && entry.trim()) submit()
              }
            }}
          />
          <button
            className="icon-btn"
            type="button"
            aria-label={tr('添加预期工具')}
            disabled={full || !entry.trim()}
            onClick={submit}
          >
            <Plus size={15} />
          </button>
        </div>
      </div>
      {tools.length > 0 && (
        <ol ref={seq} aria-label={tr('预期工具顺序')}>
          {tools.map((tool, i) => (
            <li key={i}>
              <span>
                {i + 1}. {tool}
              </span>
              {[-1, 1].map((offset) => {
                const Icon = offset === 1 ? ArrowRight : ArrowLeft
                return (
                  <button
                    type="button"
                    key={offset}
                    data-move={offset}
                    aria-label={tr(offset === 1 ? '后移工具' : '前移工具') + ' ' + (i + 1)}
                    disabled={!tools[i + offset]}
                    onClick={() => move(i, offset)}
                  >
                    <Icon size={14} />
                  </button>
                )
              })}
              <button
                type="button"
                aria-label={tr('移除工具') + ' ' + (i + 1)}
                onClick={() => change(tools.length === 1 ? [''] : tools.filter((_, index) => index !== i))}
              >
                <X size={14} />
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

type Props = {
  input: TrainingInput
  turns: Turn[]
  onChange: (value: TrainingTask | undefined) => void
}
export function TaskReview({ input, turns, onChange }: Props) {
  const tr = useT('taskReview')
  const [removing, confirm] = useState(false)
  const { task, prompt, source, label } = input
  const enabled = !!task
  const prepared = useMemo(
    () => (enabled ? prepareTask({ source, prompt, label }, turns) : undefined),
    [source, prompt, label, turns, enabled],
  )
  if (!task)
    return (
      <button
        type="button"
        className="btn sm tq-add"
        onClick={() => {
          // An empty array means explicitly no tools. Keep the draft invalid until
          // the reviewer chooses an expectation, never copy observed jobs to it.
          onChange({
            goal: prompt.length <= 2000 ? prompt : '',
            expectedTools: [''],
            expectedState: '',
            observedState: '',
          })
        }}
      >
        <Plus size={14} />
        {tr('添加任务评测')}
      </button>
    )
  const patch = (fields: Partial<TrainingTask>) => onChange({ ...task, ...fields })
  const evidence = prepared?.judge(task)
  const picking = task.expectedTools.includes('')
  const pending = picking || !task.expectedState.trim() || !task.goal.trim()
  return (
    <section className="tq-review" aria-label={tr('任务评测')}>
      <header className="ta-row ta-between">
        <strong className="ta-row">
          <Crosshair size={17} />
          {tr('任务评测')}
          <span role="status">
            <Judgment value={pending ? 'unknown' : (evidence?.verdict ?? 'unknown')} />
          </span>
        </strong>
        {removing ? (
          <div className="ta-row">
            <button type="button" className="btn sm" onClick={() => confirm(false)}>
              {tr('取消')}
            </button>
            <button
              type="button"
              className="btn sm danger"
              onClick={() => {
                confirm(false)
                onChange(undefined)
              }}
            >
              {tr('确认移除任务评测')}
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="icon-btn"
            aria-label={tr('移除任务评测')}
            onClick={() => confirm(true)}
          >
            <Trash2 size={15} />
          </button>
        )}
      </header>
      <label className="tq-goal">
        <b>{tr('任务目标')}</b>
        <input
          aria-label={tr('任务目标')}
          required
          maxLength={2000}
          value={task.goal}
          placeholder={tr('填写用户希望达成的目标')}
          onChange={(e) => patch({ goal: e.currentTarget.value })}
        />
      </label>
      <ToolSequence
        value={task.expectedTools}
        items={prepared?.candidates ?? []}
        change={(expectedTools) => patch({ expectedTools })}
      />
      <StatePicker value={task.expectedState} change={(expectedState) => patch({ expectedState })} />
      <StatePicker observed value={task.observedState} change={(observedState) => patch({ observedState })} />
      {evidence ? <Trace evidence={evidence} /> : <small>{tr('当前范围缺少来源轮次，无法判定。')}</small>}
    </section>
  )
}

export function TaskDetails({ task, evidence }: { task: TrainingTask; evidence?: TaskEvidence }) {
  const tr = useT('taskReview')
  const state = (value: string) => (presets.includes(value) ? tr(value) : value || tr('未核实'))
  return (
    <section className="tq-review">
      <strong className="ta-row">
        <Crosshair size={17} />
        {tr('任务评测')}
        <Judgment value={evidence?.verdict ?? 'unknown'} />
      </strong>
      <div>
        {tr('任务目标')} · {task.goal}
      </div>
      <div>
        {tr('预期工具顺序')} · {task.expectedTools.join(' → ') || tr('无需工具')}
      </div>
      <div>
        {tr('预期终态')} · {state(task.expectedState)}
      </div>
      <div>
        {tr('实际终态')} · {state(task.observedState)}
      </div>
      {evidence && <Trace evidence={evidence} />}
    </section>
  )
}
