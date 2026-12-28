import { RangeInput } from './RangeInput'
import { useState, useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import { ArrowDown, ArrowUp, Check, Plus, Trash2 } from 'lucide-react'
import { changeTrajectorySteps, relativeRewards, type DialogueStep, type TrainingLabel } from '../training'
import { TrajectoryReview, type TrajectoryCursor } from './TrajectoryReview'
import { useT } from './i18n'
import './training-fields.css'

type Label<K extends TrainingLabel['kind']> = Extract<TrainingLabel, { kind: K }>
type Update<T> = { value: T; change: (value: T) => void }
const letters = 'ABCDEFGH'
const roles = { user: '客户', assistant: '智能体回复', operator: '坐席', system: '系统反馈' }
const replace = <T,>(list: T[], at: number, value: T) => list.map((v, i) => (i === at ? value : v))
const without = <T,>(list: T[], at: number) => list.filter((_, i) => i !== at)
function move<T>(list: T[], index: number, target: number) {
  const next = [...list]
  next.splice(target, 0, ...next.splice(index, 1))
  return next
}

function Remove({ name, disabled, onClick }: { name: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className="icon-btn tf-remove"
      aria-label={name}
      title={name}
      disabled={disabled}
      onClick={onClick}
    >
      <Trash2 size={15} />
    </button>
  )
}

function Answer({
  name,
  value,
  change,
  rows = 3,
  readOnly,
}: Update<string> & { name: string; rows?: number; readOnly?: boolean }) {
  return (
    <label className="tf-answer">
      <b>{name}</b>
      <textarea
        aria-label={name}
        readOnly={readOnly}
        maxLength={12000}
        required
        value={value}
        rows={rows}
        onChange={(e) => change(e.target.value)}
      />
    </label>
  )
}

function Score({ name, value, change }: Update<number> & { name: string }) {
  const tr = useT()
  return (
    <div className="tf-score">
      <label>
        <b>{name}</b>
        <span>
          <input
            required
            type="number"
            aria-label={name}
            min={0}
            max={100}
            step={1}
            value={Number.isFinite(value) ? value : ''}
            placeholder="—"
            onChange={(e) => change(e.target.valueAsNumber)}
          />{' '}
          / 100
        </span>
      </label>
      <RangeInput
        aria-label={tr('拖动调整') + ' ' + name}
        min={0}
        max={100}
        value={Number.isFinite(value) ? value : 0}
        aria-valuetext={Number.isFinite(value) ? value + ' / 100' : tr('未评分')}
        onChange={(e) => change(e.target.valueAsNumber)}
      />
    </div>
  )
}

// Shortcuts belong to a focused answer button only. A prompt, score input
// or text editor in the same form must keep its usual editing shortcuts.
function chooseOption(event: KeyboardEvent<HTMLDivElement>) {
  const { target, currentTarget, key } = event
  if (
    !(target instanceof HTMLButtonElement) ||
    !target.classList.contains('tf-option') ||
    event.nativeEvent.isComposing ||
    event.nativeEvent.keyCode === 229 ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey
  )
    return
  const number = /^[1-5]$/.test(key) ? Number(key) : 0
  if (!number && !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return
  const options = Array.from(currentTarget.querySelectorAll<HTMLButtonElement>('button.tf-option'))
  const i = options.indexOf(target)
  const index = number
    ? number - 1
    : key === 'Home'
      ? 0
      : key === 'End'
        ? options.length - 1
        : i + (key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1)
  const next = options[index]
  if (!next) return
  event.preventDefault()
  if (!number) {
    next.focus()
    return
  }
  if (event.repeat) return
  next.click()
  // A numeric rating advances by one dimension. Preserve the score column
  // when there is no recorded choice in the next row.
  const following = currentTarget.closest('.tf-dimension')?.nextElementSibling
  const marked = following?.querySelector<HTMLButtonElement>('.tf-marks [aria-pressed="true"]')
  const column = following?.querySelectorAll<HTMLButtonElement>('.tf-marks button')[index]
  const focus = marked ?? column ?? next
  focus.focus()
}

function Pair({ value, change }: Update<Label<'pairwise'>>) {
  const tr = useT()
  const pick = (choice: typeof value.choice, name: string, shortcut: string) => (
    <button
      type="button"
      className="btn tf-option"
      aria-keyshortcuts={shortcut}
      aria-pressed={choice === value.choice}
      onClick={() => change({ ...value, choice })}
    >
      <Check size={15} aria-hidden />
      {tr(name)}
      <kbd aria-hidden>{shortcut}</kbd>
    </button>
  )
  return (
    <div className="tf-pair" onKeyDown={chooseOption}>
      {(['a', 'b'] as const).map((key) => (
        <section key={key} className={value.choice === key ? 'tf-preferred' : ''}>
          <Answer
            name={tr('回答') + ' ' + key.toUpperCase()}
            value={value[key]}
            rows={5}
            change={(text) => change({ ...value, [key]: text })}
          />
          {pick(key, key === 'a' ? 'A 更好' : 'B 更好', key === 'a' ? '1' : '2')}
        </section>
      ))}
      <div className="tf-tools">
        {pick('tie', '同样好', '3')}
        {pick('neither', '都不合格', '4')}
      </div>
      {(value.choice === 'tie' || value.choice === 'neither') && (
        <small role="status">{tr('保留原始判断，跳过 RM 和 DPO 偏好对。')}</small>
      )}
    </div>
  )
}

function Ranked({ value, change }: Update<string[]>) {
  const tr = useT()
  // Keep candidate names attached to replies as the annotator moves them.
  // Only the final best-to-worst order belongs in the saved label.
  const [draft, setDraft] = useState<{ responses: string[]; ids: string[] }>()
  const ids = draft?.responses === value ? draft.ids : [...letters.slice(0, value.length)]
  function update(responses: string[], next = ids) {
    setDraft({ responses, ids: next })
    change(responses)
  }
  const count = value.length
  // Measure only the two cards involved, and only for a committed move.
  // Keep DOM order and form order identical, even with reduced motion.
  const moved = useRef<{ focus: HTMLElement; positions: [HTMLElement, number][] } | null>(null)
  function reorder(focus: HTMLElement, i: number, target: number) {
    if (target < 0 || target >= count) return
    const card = focus.closest<HTMLElement>('.tf-card')
    const other = target < i ? card?.previousElementSibling : card?.nextElementSibling
    const positions: [HTMLElement, number][] = []
    if (
      card &&
      other instanceof HTMLElement &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      for (const node of [card, other]) positions.push([node, node.getBoundingClientRect().top])
    }
    moved.current = { focus, positions }
    update(move(value, i, target), move(ids, i, target))
  }
  useLayoutEffect(() => {
    const swap = moved.current
    if (!swap) return
    moved.current = null
    for (const [node] of swap.positions) {
      for (const a of node.getAnimations()) if (a.id === 'rank-swap') a.cancel()
    }
    const offsets = swap.positions.map(([node, top]) => top - node.getBoundingClientRect().top)
    const focus = swap.focus.matches(':disabled')
      ? swap.focus.closest('.tf-card')?.querySelector<HTMLButtonElement>('button:not(:disabled)')
      : swap.focus
    focus?.focus({ preventScroll: true })
    focus?.scrollIntoView({ block: 'nearest' })
    swap.positions.forEach(([node], i) => {
      node.animate([{ translate: '0 ' + offsets[i] + 'px' }, { translate: '0 0' }], {
        id: 'rank-swap',
        duration: 190,
        easing: 'cubic-bezier(.2,.75,.25,1)',
      })
    })
  }, [ids])
  return (
    <>
      <div className="tf-bar">
        <b className="tf-order-help">
          {tr('按偏好从高到低排列')} <kbd>Alt + ↑ / ↓</kbd>
        </b>
        <code className="tf-order" aria-live="polite">
          {ids.join(' > ')}
        </code>
      </div>
      {value.map((response, i) => {
        const id = ids[i]
        const arrow = (offset: number) => {
          const target = i + offset
          const name = tr(offset < 0 ? '上移回答' : '下移回答') + ' ' + id
          return (
            <button
              type="button"
              className="icon-btn"
              aria-label={name}
              title={name + (offset < 0 ? ' · Alt + ↑' : ' · Alt + ↓')}
              disabled={target < 0 || target >= count}
              onClick={(event) => reorder(event.currentTarget, i, target)}
            >
              {offset < 0 ? <ArrowUp size={16} /> : <ArrowDown size={16} />}
            </button>
          )
        }
        return (
          <section key={id} className="tf-card">
            <div className="tf-bar">
              <b>
                <span className="tf-index" key={i}>
                  {i + 1}
                </span>
                {tr('回答')} {id}
              </b>
              <div className="tf-tools">
                {arrow(-1)}
                {arrow(1)}
                <Remove
                  name={tr('移除回答') + ' ' + id}
                  disabled={count <= 2}
                  onClick={() => update(without(value, i), without(ids, i))}
                />
              </div>
            </div>
            <textarea
              aria-label={tr('回答') + ' ' + id}
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              onKeyDown={(event) => {
                if (
                  !event.altKey ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.shiftKey ||
                  event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229 ||
                  !['ArrowUp', 'ArrowDown'].includes(event.key)
                )
                  return
                event.preventDefault()
                if (!event.repeat) reorder(event.currentTarget, i, i + (event.key === 'ArrowUp' ? -1 : 1))
              }}
              required
              maxLength={12000}
              rows={2}
              value={response}
              onChange={(e) => update(replace(value, i, e.target.value))}
            />
          </section>
        )
      })}
      <div className="tf-bar">
        <button
          type="button"
          className="btn sm"
          disabled={count >= letters.length}
          onClick={() => update([...value, ''], [...ids, [...letters].find((id) => !ids.includes(id))!])}
        >
          <Plus size={14} />
          {tr('添加回答')}
        </button>
        <small>
          {count} / {letters.length}
        </small>
      </div>
    </>
  )
}

function Dimensions({ value, change }: Update<Label<'dimensions'>['dimensions']>) {
  const tr = useT()
  const names = value.map((d) => d.name.normalize('NFKC').toLowerCase().replace(/\s+/gu, ''))
  const hasDuplicate = names.some((name, i) => !!name && names.indexOf(name) !== i)
  return (
    <>
      <div className="tf-bar">
        <b>{tr('逐项打分')}</b>
        <small>{tr('1 分最低，5 分最高')}</small>
      </div>
      {value.map((d, i) => {
        const name = tr('维度名称') + ' ' + (i + 1)
        const invalid = names[i] && names.indexOf(names[i]) !== i
        return (
          <div className="tf-dimension" key={i}>
            <input
              aria-label={name}
              placeholder={name}
              maxLength={40}
              required
              value={d.name}
              aria-invalid={!!invalid}
              onChange={(e) => change(replace(value, i, { ...d, name: e.target.value }))}
            />
            <div
              className="tf-marks"
              onKeyDown={chooseOption}
              role="group"
              aria-label={tr('维度评分') + ' ' + (i + 1)}
            >
              {[1, 2, 3, 4, 5].map((score) => (
                <button
                  key={score}
                  className="tf-option"
                  type="button"
                  aria-pressed={d.score === score}
                  aria-keyshortcuts={String(score)}
                  aria-label={(d.name.trim() || name) + ' ' + score + ' ' + tr('分')}
                  onClick={() => change(replace(value, i, { ...d, score }))}
                >
                  {score}
                </button>
              ))}
            </div>
            <Remove
              name={tr('移除维度') + ' ' + (i + 1)}
              disabled={value.length <= 2}
              onClick={() => change(without(value, i))}
            />
          </div>
        )
      })}
      {hasDuplicate && (
        <small className="tf-error" role="alert">
          {tr('维度名称不能重复。')}
        </small>
      )}
      <div className="tf-bar">
        <button
          type="button"
          className="btn sm"
          disabled={value.length >= 12}
          onClick={() => change([...value, { name: '', score: NaN }])}
        >
          <Plus size={14} />
          {tr('添加维度')}
        </button>
        <small>{value.length} / 12</small>
      </div>
    </>
  )
}

function Steps({ value, change }: Update<DialogueStep[]>) {
  const tr = useT()
  return (
    <>
      <div className="tf-bar">
        <b>{tr('多轮对话')}</b>
        <small>
          {value.length} / 60 {tr('步')}
        </small>
      </div>
      {value.map((step, i) => {
        const name = tr('步骤') + ' ' + (i + 1)
        const fixed = i === 0
        return (
          <section key={i} className="tf-step">
            <div className="tf-bar">
              <div className="tf-tools">
                <span className="tf-index">{i + 1}</span>
                {fixed ? (
                  <b>{tr(roles[step.role])}</b>
                ) : (
                  <select
                    value={step.role}
                    aria-label={name + ' ' + tr('角色')}
                    onChange={(e) =>
                      change(replace(value, i, { ...step, role: e.target.value as DialogueStep['role'] }))
                    }
                  >
                    {Object.entries(roles).map(([role, label]) => (
                      <option key={role} value={role}>
                        {tr(label)}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              {!fixed && (
                <Remove
                  name={tr('移除步骤') + ' ' + (i + 1)}
                  disabled={value.length <= 4}
                  onClick={() => change(without(value, i))}
                />
              )}
            </div>
            {fixed ? (
              <p className="tf-read">{step.text || tr('请在上方填写客户原话。')}</p>
            ) : (
              <textarea
                required
                rows={2}
                maxLength={12000}
                value={step.text}
                aria-label={name}
                onChange={(e) => change(replace(value, i, { ...step, text: e.target.value }))}
              />
            )}
          </section>
        )
      })}
      <div className="tf-tools">
        <button
          type="button"
          className="btn sm"
          disabled={value.length > 58}
          onClick={() => change([...value, { role: 'user', text: '' }, { role: 'assistant', text: '' }])}
        >
          <Plus size={14} />
          {tr('添加一轮')}
        </button>
        <button
          type="button"
          className="btn sm"
          disabled={value.length >= 60}
          onClick={() =>
            change([...value, { role: value.at(-1)?.role === 'user' ? 'assistant' : 'user', text: '' }])
          }
        >
          <Plus size={14} />
          {tr('添加步骤')}
        </button>
      </div>
    </>
  )
}

function Reward({ name, value, change }: Update<number> & { name: string }) {
  return (
    <label className="tf-reward">
      <b>{name}</b>
      <input
        aria-label={name}
        type="number"
        min={-10000}
        max={10000}
        step="any"
        required
        placeholder="—"
        value={Number.isFinite(value) ? value : ''}
        onChange={(e) => change(e.target.valueAsNumber)}
      />
    </label>
  )
}

function Sampling({ value, change, locked }: Update<Label<'ppo' | 'grpo'>> & { locked: boolean }) {
  const tr = useT()
  const responses = value.kind === 'grpo' ? value.responses : []
  const ready = responses.length > 0 && responses.every((r) => Math.abs(r.reward) <= 10000)
  const relative = ready ? relativeRewards(responses.map((r) => r.reward)) : []
  return (
    <>
      <div className="tf-source">
        {(['policy', 'rolloutId'] as const).map((key) => (
          <label className="tf-answer" key={key}>
            <b>{tr(key === 'policy' ? '采样策略' : '采样 ID')}</b>
            <input
              maxLength={120}
              readOnly={locked}
              title={locked ? value[key] : undefined}
              required
              value={value[key]}
              onChange={(e) => change({ ...value, [key]: e.target.value })}
            />
          </label>
        ))}
      </div>
      <small>
        {tr(locked ? '采样信息与生成回复已锁定。' : '填写实际采样的策略版本与批次标识。')}{' '}
        {tr('奖励值可为负数，范围为 −10000 至 10000。')}
      </small>
      {value.kind === 'ppo' ? (
        <>
          <Answer
            name={tr('生成回复')}
            readOnly={locked}
            value={value.response}
            change={(response) => change({ ...value, response })}
          />
          <Reward
            name={tr('奖励值')}
            value={value.reward}
            change={(reward) => change({ ...value, reward })}
          />
        </>
      ) : (
        <>
          {responses.map((r, i) => (
            <section className="tf-card" key={i}>
              <div className="tf-bar">
                <b>
                  {tr('回答')} {letters[i]}
                </b>
                {!locked && (
                  <Remove
                    name={tr('移除回答') + ' ' + letters[i]}
                    disabled={responses.length <= 2}
                    onClick={() => change({ ...value, responses: without(responses, i) })}
                  />
                )}
              </div>
              <textarea
                readOnly={locked}
                required
                rows={2}
                maxLength={12000}
                aria-label={tr('回答') + ' ' + letters[i]}
                value={r.response}
                onChange={(e) =>
                  change({ ...value, responses: replace(responses, i, { ...r, response: e.target.value }) })
                }
              />
              <div className="tf-bar">
                <Reward
                  name={tr('奖励值') + ' ' + letters[i]}
                  value={r.reward}
                  change={(reward) =>
                    change({ ...value, responses: replace(responses, i, { ...r, reward }) })
                  }
                />
                {ready && (
                  <small>
                    {tr('组内相对奖励')} <b>{relative[i]}</b>
                  </small>
                )}
              </div>
            </section>
          ))}
          {!locked && (
            <div className="tf-bar">
              <button
                type="button"
                className="btn sm"
                disabled={responses.length >= letters.length}
                onClick={() => change({ ...value, responses: [...responses, { response: '', reward: NaN }] })}
              >
                <Plus size={14} />
                {tr('添加回答')}
              </button>
              <small>
                {responses.length} / {letters.length}
              </small>
            </div>
          )}
        </>
      )}
    </>
  )
}

type Props = {
  label: TrainingLabel
  onChange: (value: TrainingLabel) => void
  lockedSteps: boolean
  lockedRollout?: boolean
  cursor: TrajectoryCursor
}
export function TrainingFields({ label, onChange, lockedSteps, lockedRollout = false, cursor }: Props) {
  const tr = useT()
  return (
    <div className="tf-fields">
      {label.kind === 'sft' && (
        <Answer
          name={tr('标准答案')}
          rows={5}
          value={label.response}
          change={(response) => onChange({ ...label, response })}
        />
      )}
      {(label.kind === 'pointwise' || label.kind === 'dimensions') && (
        <Answer
          name={tr('待评回复')}
          value={label.response}
          change={(response) => onChange({ ...label, response })}
        />
      )}
      {label.kind === 'pointwise' && (
        <Score name={tr('质量评分')} value={label.score} change={(score) => onChange({ ...label, score })} />
      )}
      {label.kind === 'pairwise' && <Pair value={label} change={onChange} />}
      {label.kind === 'listwise' && (
        <Ranked value={label.responses} change={(responses) => onChange({ ...label, responses })} />
      )}
      {label.kind === 'dimensions' && (
        <Dimensions value={label.dimensions} change={(dimensions) => onChange({ ...label, dimensions })} />
      )}
      {label.kind === 'trajectory' && (
        <>
          {!lockedSteps && (
            <>
              {(!!label.marks?.length || label.outcome || Number.isFinite(label.score)) && (
                <small>{tr('修改对话会清除该轮及后续标注，并重置整段结果和得分。')}</small>
              )}
              <Steps value={label.steps} change={(steps) => onChange(changeTrajectorySteps(label, steps))} />
            </>
          )}
          <TrajectoryReview label={label} onChange={onChange} cursor={cursor} />
          <Score
            name={tr('最终得分')}
            value={label.score}
            change={(score) => onChange({ ...label, score })}
          />
        </>
      )}
      {(label.kind === 'ppo' || label.kind === 'grpo') && (
        <Sampling value={label} change={onChange} locked={lockedRollout} />
      )}
    </div>
  )
}
