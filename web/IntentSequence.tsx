import { Plus, X } from 'lucide-react'
import { sequenceSeparator } from '../routing'
import type { IntentRule } from '../shared'
import { useT } from './i18n'
import './intent-sequence.css'

export function IntentSequence({
  value,
  rules,
  change,
}: {
  value: string
  rules: IntentRule[]
  change: (next: string) => void
}) {
  const tr = useT()
  const list = value.split(sequenceSeparator)
  const options = [...new Set([...rules.map((r) => r.type), 'unknown', ...list].filter(Boolean))]
  function update(index: number, next?: string) {
    const result = list.slice()
    if (next === undefined) result.splice(index, 1)
    else result[index] = next
    change(result.join(sequenceSeparator))
  }
  return (
    <div className="intent-sequence">
      {list.map((v, i) => (
        <div key={i}>
          <label className="field">
            {i === 0 ? tr('预期意图') : tr('后续意图') + ' ' + (i + 1)}
            <select value={v} required onChange={(e) => update(i, e.target.value)}>
              <option value="">{tr('选择预期意图')}</option>
              {options.map((id) => (
                <option key={id} value={id}>
                  {rules.find((r) => r.type === id)?.name || (id === 'unknown' ? tr('未识别') : tr('已移除'))}{' '}
                  · {id}
                </option>
              ))}
            </select>
          </label>
          {list.length > 1 && (
            <button
              type="button"
              className="btn"
              aria-label={tr('移除意图') + ' ' + (i + 1)}
              onClick={() => update(i)}
            >
              <X size={14} />
            </button>
          )}
        </div>
      ))}
      {list.length < 8 && (
        <button
          type="button"
          className="sequence-add"
          disabled={!list.every(Boolean)}
          onClick={() => update(list.length, '')}
        >
          <Plus size={13} />
          {tr('添加后续意图')}
        </button>
      )}
      <small>
        {tr(
          list.length > 1 ? '按完整顺序比对，漏项或多项均失败。' : '只比对首项。添加后续意图可检查完整顺序。',
        )}
      </small>
    </div>
  )
}
