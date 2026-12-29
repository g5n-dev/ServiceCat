import { ChevronUp, ChevronDown, Search, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState, useMemo } from 'react'
import type { Step } from './dialogueTimeline'
import type { State } from '../shared'
import { useT } from './i18n'
import { slotLabel } from './dialogueEntities'
import { displayReading, slotValue, candidateName } from './SignalValues'
import { pathTitle } from './IntentDials'

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
type Translate = (s: string) => string
// Index the displayed evidence of this step only. In particular, a guest
// estimate never acquires the words or code from the subsequent final turn.
function terms(step: Step, state: State, tr: Translate) {
  const value = step.reading
  const point = step.point
  const words = [tr(step.label), tr('第 {n} 轮').replace('{n}', String(step.turn.ordinal))]
  if (step.text) words.push(step.text)
  if (step.stage === 'prefetch' && step.detail) words.push(step.detail)
  if (step.switched) {
    words.push(tr(step.switched))
    if (step.previous?.type) words.push(displayReading(step.previous, state, tr))
  }
  if (value?.type) words.push(displayReading(value, state, tr))
  if (value?.plan) {
    for (const item of value.plan.items) {
      words.push(candidateName(item, state, tr))
      if (item.priority !== undefined) words.push(tr('优先级') + ' ' + item.priority)
      if (item.approval) words.push(tr('预计需审批'))
      if (item.parent) words.push(tr('前置') + ' #' + item.parent)
      if (item.missing) words.push(tr('待补充') + ' ' + tr(slotLabel(item.missing)))
    }
  }
  if (step.stage === 'intent' && step.turn.intents.length > 1) {
    const actor = step.turn.intents.find((i) => i.id === step.actor && i.messageId === step.turn.input.id)
    if (actor?.priority !== undefined) words.push(tr('优先级') + ' ' + actor.priority)
    const parent = actor?.parentIntentId && step.turn.intents.find((i) => i.id === actor.parentIntentId)
    if (parent && parent.rank) words.push(tr('前置') + ' #' + parent.rank)
  }
  if (point) {
    words.push(pathTitle(point, state, tr))
    if (point.flowName) words.push(point.flowName)
    if (point.field) words.push(tr(slotLabel(point.field)))
  }
  if (typeof step.job?.input.orderId === 'string') words.push(step.job.input.orderId)
  for (const change of step.changes) {
    words.push(tr(slotLabel(change.name)), tr(change.kind))
    if (change.before !== undefined) words.push(slotValue(change.before, tr))
    if (change.after !== undefined) words.push(slotValue(change.after, tr))
  }
  return words.map(normalize).join('\n')
}

type Props = {
  rows: Step[]
  state: State
  index: number
  scope: string
  seek: (n: number) => void
  close: () => void
}
export function ReplayFind({ rows, state, index, scope, seek, close }: Props) {
  const tr = useT()
  const [text, set] = useState('')
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    input.current?.focus()
  }, [])
  const fields = useMemo(
    () => rows.map((s) => terms(s, state, tr)),
    [rows, state.rules, state.capabilities, tr],
  )
  const needle = normalize(text)
  const hits = useMemo(() => {
    const matches: number[] = []
    if (needle)
      fields.forEach((value, n) => {
        if (value.includes(needle)) matches.push(n)
      })
    return matches
  }, [fields, needle])
  const position = hits.indexOf(index)
  function next(back = false) {
    if (!hits.length) return
    const target = back
      ? (hits.findLast((n) => n < index) ?? hits.at(-1)!)
      : (hits.find((n) => n > index) ?? hits[0])
    seek(target)
  }
  function find(raw: string) {
    const query = normalize(raw)
    if (!query) return
    const n = fields.findIndex((line) => line.includes(query))
    if (n >= 0) seek(n)
  }
  return (
    <div
      className="dr-find"
      role="search"
      aria-label={tr('在回放中查找')}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close()
        } else if (e.key === 'Enter' && e.target === input.current) {
          e.preventDefault()
          next(e.shiftKey)
        }
      }}
    >
      <label>
        <Search size={15} aria-hidden />
        <span className="ellipsis">{scope}</span>
        <input
          ref={input}
          type="search"
          autoComplete="off"
          spellCheck={false}
          value={text}
          maxLength={160}
          aria-label={tr('查找原话、意图、槽位或流程')}
          placeholder={tr('查找原话、意图、槽位或流程')}
          onChange={(e) => {
            set(e.target.value)
            if (!(e.nativeEvent as InputEvent).isComposing) find(e.target.value)
          }}
          onCompositionEnd={(e) => find(e.currentTarget.value)}
        />
        <output aria-live="polite">
          {needle && (hits.length ? (position >= 0 ? position + 1 + ' / ' : '') + hits.length : tr('无匹配'))}
        </output>
      </label>
      <button
        type="button"
        className="icon-btn"
        aria-label={tr('上一处匹配')}
        title={tr('上一处匹配') + ' · Shift + Enter'}
        disabled={!hits.length}
        onClick={() => next(true)}
      >
        <ChevronUp size={17} />
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-label={tr('下一处匹配')}
        title={tr('下一处匹配') + ' · Enter'}
        disabled={!hits.length}
        onClick={() => next()}
      >
        <ChevronDown size={17} />
      </button>
      <button type="button" className="icon-btn" aria-label={tr('关闭查找')} onClick={close}>
        <X size={16} />
      </button>
    </div>
  )
}
