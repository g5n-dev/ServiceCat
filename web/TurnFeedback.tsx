import { Flag, ChevronDown } from 'lucide-react'
import { caseCauses, type BadCase } from '../badcases'
import { sequenceSeparator, validSequence } from '../routing'
import type { State } from '../shared'
import type { Turn } from '../turns'
import { useT } from './i18n'
import { IntentSequence } from './IntentSequence'
import { ordered } from './turnView'

export function newFeedback(t: Turn) {
  const cause: BadCase['cause'] = t.events.some((e) => e.type === 'asr.failed')
    ? 'voice'
    : t.jobs.some((j) => j.status === 'failed' || j.status === 'uncertain') ||
        t.intents.some((i) => i.status === 'partial' || i.status === 'uncertain')
      ? 'action'
      : t.intents.some((i) => i.type === 'unknown')
        ? 'intent'
        : 'answer'
  return {
    cause,
    expected:
      ordered(t)
        .map((i) => i.type)
        .join(sequenceSeparator) || 'unknown',
    outcome: '',
    text: '',
  }
}
export type Feedback = ReturnType<typeof newFeedback>
export function canSubmit(t: Turn, d: Feedback, state: State) {
  return (
    !!(t.input.text.trim() || d.text.trim()) &&
    validSequence(d.expected) &&
    d.expected
      .split(sequenceSeparator)
      .every((type) => type === 'unknown' || state.rules.some((r) => r.type === type))
  )
}
export function TurnFeedback({
  turn: t,
  state,
  draft,
  patch,
}: {
  turn: Turn
  state: State
  draft: Feedback
  patch: (d: Partial<Feedback>) => void
}) {
  const tr = useT()
  const missing = draft.expected
    .split(sequenceSeparator)
    .some((type) => type !== 'unknown' && !state.rules.some((r) => r.type === type))
  return (
    <div className="td-form">
      <div className="td-heading">
        <h3>
          <Flag size={16} />
          {tr('标记问题')}
        </h3>
        <small>{tr('自动关联原话与执行记录')}</small>
      </div>
      <fieldset>
        <legend>{tr('问题归因')}</legend>
        {Object.entries(caseCauses).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={key === draft.cause}
            onClick={() => patch({ cause: key as Feedback['cause'] })}
          >
            {tr(label)}
          </button>
        ))}
      </fieldset>
      {!t.input.text.trim() && (
        <label className="field">
          {tr('用户输入')}
          <textarea
            value={draft.text}
            maxLength={12000}
            rows={2}
            placeholder={tr('仅含附件，请填写用于复测的文字。')}
            onChange={(e) => patch({ text: e.target.value })}
          />
        </label>
      )}
      <label className="field">
        {tr('期望结果')}
        <textarea
          maxLength={2000}
          rows={4}
          value={draft.outcome}
          onChange={(e) => patch({ outcome: e.target.value })}
          placeholder={tr('写下更合适的回复或办理方式，方便后续调优')}
        />
      </label>
      <details key={draft.cause} open={draft.cause === 'intent' || missing}>
        <summary>
          {tr('预期意图')}
          <ChevronDown size={15} />
          <small>{draft.expected}</small>
        </summary>
        <IntentSequence
          rules={state.rules}
          value={draft.expected}
          change={(expected) => patch({ expected })}
        />
      </details>
      {missing && <p className="danger">{tr('请检查预期意图，移除失效规则。')}</p>}
      <small>{tr('收录后进入 Badcase 待分析列表，不会更改线上回复。')}</small>
    </div>
  )
}
