import { useRef, useState, useLayoutEffect } from 'react'
import { Sparkles, Undo2, Check, X, LoaderCircle } from 'lucide-react'
import { normalizeAnswer, type TrainingInput, type TrainingLabel } from '../training'
import type { ModelConfig } from '../models'
import { api } from './ui'
import { useT } from './i18n'
import './training-suggestions.css'

type Mode = 'answer' | 'review'
type Batch = { policy: string; rolloutId: string; suggestions: string[]; mode: Mode }
type Props = {
  input: TrainingInput
  dirty: boolean
  models: ModelConfig[]
  change: (input: TrainingInput, dirty: boolean) => void
  close: () => void
}
function answers(label: TrainingLabel): string[] {
  switch (label.kind) {
    case 'sft':
    case 'pointwise':
    case 'dimensions':
      return [label.response]
    case 'pairwise':
      return [label.a, label.b]
    case 'listwise':
      return label.responses
    default:
      return []
  }
}

// Never attach an old human preference or score to the model's new answer.
function apply(label: TrainingLabel, slot: number, text: string): TrainingLabel {
  switch (label.kind) {
    case 'sft':
      return { ...label, response: text }
    case 'pointwise':
      return { ...label, response: text, score: NaN }
    case 'dimensions':
      return { ...label, response: text, dimensions: label.dimensions.map((d) => ({ ...d, score: NaN })) }
    case 'pairwise':
      return { ...label, [slot === 0 ? 'a' : 'b']: text, choice: '' as 'a' }
    case 'listwise':
      return { ...label, responses: label.responses.map((r, i) => (i === slot ? text : r)) }
    default:
      throw Error('Unsupported label')
  }
}
export default function TrainingSuggestions({ input, models, dirty, change, close }: Props) {
  const tr = useT()
  const [model, choose] = useState(models[0]?.id ?? '')
  const selected = models.find((m) => m.id === model)
  const [busy, setBusy] = useState<Mode>()
  const [batch, show] = useState<Batch>()
  const [warning, warn] = useState('')
  const [target, setTarget] = useState<number>()
  const [confirmation, confirm] = useState<number>()
  const [previous, undo] = useState<{ input: TrainingInput; dirty: boolean }>()
  const pending = useRef<AbortController | null>(null)
  const owned = useRef(input)
  const responses = answers(input.label)
  const empty = responses.findIndex((r) => !r.trim())
  const slot = target ?? (empty < 0 ? 0 : empty)
  const canRun = !!selected && !!input.prompt.trim() && input.prompt.length <= 12000 && !busy
  const tooLong = responses.reduce((a, v) => a + v.length, 0) > 12000
  function reset() {
    pending.current?.abort()
    pending.current = null
    setBusy(undefined)
    show(undefined)
    confirm(undefined)
    setTarget(undefined)
    warn('')
    undo(undefined)
  }
  // The only edits allowed to retain a batch are this panel's own apply
  // and undo. An independent edit invalidates even an identical new prompt.
  useLayoutEffect(() => {
    if (owned.current !== input) reset()
    owned.current = input
    return () => pending.current?.abort()
  }, [input])
  useLayoutEffect(() => {
    reset()
  }, [selected?.id, selected?.provider, selected?.model, selected?.baseUrl])
  async function generate(mode: Mode) {
    if (pending.current || !canRun || !selected) return
    reset()
    const c = new AbortController()
    pending.current = c
    setBusy(mode)
    try {
      const result = await api<Omit<Batch, 'mode'>>(
        '/training/suggestions',
        {
          modelId: selected.id,
          prompt: input.prompt,
          mode,
          ...(mode === 'review' && { responses }),
        },
        'POST',
        c.signal,
      )
      if (c.signal.aborted || pending.current !== c || owned.current !== input) return
      if (
        !Array.isArray(result?.suggestions) ||
        !result.suggestions.length ||
        result.suggestions.length > 3 ||
        result.suggestions.some((s) => typeof s !== 'string' || !s.trim() || s.length > 1000)
      )
        throw Error('未获得有效建议，请检查模型输出格式')
      show({ ...result, mode })
    } catch (e) {
      if (!c.signal.aborted) warn(e instanceof Error ? e.message : '操作失败')
    } finally {
      if (pending.current === c) {
        pending.current = null
        setBusy(undefined)
      }
    }
  }
  const review = batch?.mode === 'review'
  const current = review ? input.note : responses[slot]
  const rated =
    input.label.kind === 'pointwise'
      ? Number.isFinite(input.label.score)
      : input.label.kind === 'dimensions'
        ? input.label.dimensions.some((d) => Number.isFinite(d.score))
        : input.label.kind === 'pairwise' && !!input.label.choice
  function adopt(text: string, i: number) {
    if (!batch || input !== owned.current) return
    if ((current.trim() || (!review && rated)) && confirmation !== i) {
      confirm(i)
      return
    }
    const next = review ? { ...input, note: text } : { ...input, label: apply(input.label, slot, text) }
    undo({ input, dirty })
    confirm(undefined)
    setTarget(undefined)
    owned.current = next
    change(next, true)
  }
  return (
    <section className="ta-suggest" aria-label={tr('AI 候选')}>
      <div className="ta-row">
        <strong>
          <Sparkles size={15} />
          {tr('AI 候选')}
        </strong>
        {!!models.length && (
          <select
            value={selected?.id ?? ''}
            aria-label={tr('候选模型')}
            disabled={!!busy}
            onChange={(e) => choose(e.target.value)}
          >
            {!selected && <option value="">{tr('请选择已启用的对话模型')}</option>}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name} · {m.model}
              </option>
            ))}
          </select>
        )}
        <button type="button" className="icon-btn" aria-label={tr('收起 AI 候选')} onClick={close}>
          <X size={15} />
        </button>
      </div>
      {!models.length ? (
        <p>{tr('请先在模型接入中启用对话模型。仍可手工标注。')}</p>
      ) : (
        <>
          <p>{tr('答复只发送原话，理由还会发送待评回复。每次生成调用一次模型，可能计费。')}</p>
          <div className="ta-row">
            <button
              className="btn sm"
              type="button"
              disabled={!canRun}
              onClick={() => void generate('answer')}
            >
              {busy === 'answer' && <LoaderCircle className="spin" size={14} />}
              {tr('生成答复')}
            </button>
            <button
              className="btn sm"
              type="button"
              disabled={!canRun || tooLong || responses.some((r) => !r.trim())}
              onClick={() => void generate('review')}
            >
              {busy === 'review' && <LoaderCircle className="spin" size={14} />}
              {tr('生成理由')}
            </button>
            {busy && (
              <button type="button" className="btn sm" onClick={reset}>
                {tr('取消生成')}
              </button>
            )}
            {previous && (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  owned.current = previous.input
                  change(previous.input, previous.dirty)
                  undo(undefined)
                  confirm(undefined)
                  setTarget(undefined)
                }}
              >
                <Undo2 size={13} />
                {tr('撤销采用')}
              </button>
            )}
            {batch && !review && responses.length > 1 && (
              <select
                aria-label={tr('填入位置')}
                value={slot}
                onChange={(e) => {
                  setTarget(Number(e.target.value))
                  confirm(undefined)
                }}
              >
                {responses.map((_, i) => (
                  <option value={i} key={i}>
                    {tr('填入位置')} · {i + 1}
                  </option>
                ))}
              </select>
            )}
          </div>
          {tooLong && <small>{tr('待评回复合计超过 12000 字，无法生成理由。')}</small>}
          {warning && <p role="alert">{tr(warning)}</p>}
          {batch && (
            <>
              <small role="status">
                {tr(review ? '标注理由' : '答复候选')} · {batch.policy} · {tr('请核实后保存')}
              </small>
              {batch.suggestions.map((s, i) => {
                const exists = (review ? [input.note] : responses).some(
                  (v) => normalizeAnswer(v) === normalizeAnswer(s),
                )
                return (
                  <div className="ta-candidate" key={i}>
                    <span>{s}</span>
                    <button type="button" className="btn sm" disabled={exists} onClick={() => adopt(s, i)}>
                      {exists && <Check size={14} />}
                      {tr(exists ? '已填入' : confirmation === i ? '确认替换' : '采用')}
                    </button>
                  </div>
                )
              })}
              {confirmation !== undefined && rated && !review && (
                <small>{tr('替换后需重新打分或判断偏好。')}</small>
              )}
            </>
          )}
        </>
      )}
    </section>
  )
}
