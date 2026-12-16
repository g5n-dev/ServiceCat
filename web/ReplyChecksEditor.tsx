import { Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import type { ReplyCheck } from '../replyChecks'
import { useT } from './i18n'
import './reply-checks.css'
const names = {
  includes: '必须包含任一话术',
  excludes: '禁止出现任一话术',
  minLength: '最少字数',
  maxLength: '最多字数',
  reference: '与预期回复一致',
  answer: '意图标准答案',
  aiLabel: 'AI 意图打标',
  ai: 'AI 按标准评分',
}
const sources = { preferExpected: '优先预期，缺失时用实际', observed: '实际意图', expected: '预期意图' }
const matches = { exact: '整句匹配任一答案', any: '命中任一关键点', all: '命中全部关键点' }
const requiresIntent = (type: ReplyCheck['type']) => type === 'answer' || type === 'aiLabel'
const sourceOf = (c: ReplyCheck) => c.intentSource ?? (requiresIntent(c.type) ? 'preferExpected' : 'observed')

function LabelOptions({
  check: c,
  change,
}: {
  check: ReplyCheck
  change?: (patch: Partial<ReplyCheck>) => void
}) {
  const tr = useT()
  const labels = c.labels ?? []
  // Renaming a label can briefly duplicate a neighbour. Keep the checkboxes
  // attached to their rows while the text is being edited.
  const [draft, remember] = useState<{ labels: string[]; flags: boolean[] }>()
  const selected = draft?.labels === labels ? draft.flags : labels.map((x) => !!c.acceptedLabels?.includes(x))
  const valid = labels.map((x) => x.trim())
  const invalid = valid.some((x) => !x) || new Set(valid).size !== valid.length
  const count = selected.filter(Boolean).length
  function update(next: string[], flags: boolean[]) {
    remember({ labels: next, flags })
    change?.({ labels: next, acceptedLabels: next.filter((_, i) => flags[i]) })
  }
  if (!change)
    return (
      <div className="ev-actions">
        {labels.map((label, i) => (
          <span
            key={i}
            className={'tag ' + (selected[i] ? 'green' : '')}
            style={{ whiteSpace: 'normal', maxWidth: '100%' }}
          >
            {label} · {tr(selected[i] ? '通过' : '未通过')}
          </span>
        ))}
      </div>
    )
  return (
    <div style={{ display: 'grid', gap: 8, minWidth: 0 }}>
      <div className="ev-actions" style={{ justifyContent: 'space-between' }}>
        <b>
          {tr('候选标签')} · {labels.length} / 8
        </b>
        <button
          type="button"
          className="btn sm"
          disabled={labels.length >= 8}
          onClick={() => update([...labels, ''], [...selected, false])}
        >
          <Plus size={14} />
          {tr('添加标签')}
        </button>
      </div>
      <small>{tr('设置 2 至 8 个不同的标签。勾选可通过的标签，其余标签视为未通过。')}</small>
      {labels.map((label, i) => (
        <div key={i} className="ev-actions" style={{ gap: 7 }}>
          <input
            required
            maxLength={24}
            style={{ flex: '1 1 86px', minWidth: 0 }}
            aria-label={tr('标签名称') + ' ' + (i + 1)}
            placeholder={tr('标签名称')}
            aria-invalid={!valid[i] || valid.indexOf(valid[i]) !== i}
            value={label}
            onChange={(e) =>
              update(
                labels.map((x, j) => (i === j ? e.target.value : x)),
                selected,
              )
            }
          />
          <label>
            <input
              type="checkbox"
              aria-label={tr('通过标签') + ' ' + (i + 1)}
              checked={selected[i]}
              onChange={(e) =>
                update(
                  labels,
                  selected.map((x, j) => (i === j ? e.target.checked : x)),
                )
              }
            />{' '}
            {tr('通过')}
          </label>
          <button
            type="button"
            className="icon-btn"
            title={tr('移除标签')}
            aria-label={tr('移除标签') + ' ' + (i + 1)}
            disabled={labels.length <= 2}
            onClick={() =>
              update(
                labels.filter((_, j) => i !== j),
                selected.filter((_, j) => i !== j),
              )
            }
          >
            <Trash2 size={14} />
          </button>
        </div>
      ))}
      {(invalid || !count || count === labels.length) && (
        <small role="alert">
          {tr(invalid ? '标签名称不能为空或重复。' : '至少选择一个通过标签，并保留一个未通过标签。')}
        </small>
      )}
      <div className="ev-actions">
        <label>
          {tr('置信门槛')}{' '}
          <input
            type="number"
            min={0}
            max={100}
            step={1}
            required
            style={{ width: 78 }}
            value={c.threshold ?? ''}
            onChange={(e) =>
              change({ threshold: e.target.value === '' ? undefined : Number(e.target.value) })
            }
          />{' '}
          %
        </label>
        <small>{tr('低于门槛时待人工复核。')}</small>
      </div>
    </div>
  )
}

export function ReplyChecksEditor({
  checks,
  onChange,
}: {
  checks: ReplyCheck[]
  onChange?: (next: ReplyCheck[]) => void
}) {
  const tr = useT()
  if (!checks.length && !onChange) return null
  const edit = (id: string, patch: Partial<ReplyCheck>) =>
    onChange?.(checks.map((c) => (c.id === id ? { ...c, ...patch } : c)))
  function changeType(c: ReplyCheck, type: ReplyCheck['type']) {
    const labels = type === 'aiLabel' ? ['已满足', '部分满足', '答非所问'].map(tr) : undefined
    edit(c.id, {
      type,
      value: '',
      sensitive: false,
      answerMode: type === 'answer' ? 'exact' : undefined,
      intentSource: requiresIntent(type) ? 'preferExpected' : 'observed',
      labels,
      acceptedLabels: labels?.slice(0, 1),
      threshold: type === 'ai' || type === 'aiLabel' ? 80 : undefined,
    })
  }
  return (
    <section className="rc-editor">
      <div className="ev-actions">
        <strong>
          {tr('回复质检')} · {checks.length} / 10
        </strong>
        {onChange && (
          <button
            type="button"
            className="btn sm"
            disabled={checks.length >= 10}
            onClick={() =>
              onChange([...checks, { id: crypto.randomUUID(), name: '', type: 'excludes', value: '' }])
            }
          >
            <Plus size={14} />
            {tr('添加检查项')}
          </button>
        )}
      </div>
      {checks.map((c) => (
        <div className="rc-check" key={c.id}>
          {onChange ? (
            <>
              <div className="ev-actions">
                <input
                  required
                  aria-label={tr('检查项名称')}
                  placeholder={tr('检查项名称')}
                  value={c.name}
                  maxLength={40}
                  onChange={(e) => edit(c.id, { name: e.target.value })}
                />
                <select
                  aria-label={tr('检查方式')}
                  value={c.type}
                  onChange={(e) => changeType(c, e.target.value as ReplyCheck['type'])}
                >
                  {Object.entries(names).map(([k, v]) => (
                    <option value={k} key={k}>
                      {tr(v)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  title={tr('移除检查项')}
                  className="icon-btn"
                  onClick={() => onChange(checks.filter((x) => x.id !== c.id))}
                >
                  <Trash2 size={14} />
                </button>
              </div>
              <div className="ev-actions">
                <label className="field" style={{ minWidth: 0, flex: '1 1 148px' }}>
                  {tr('适用意图')}
                  {requiresIntent(c.type) && ' *'}
                  <input
                    aria-label={tr('适用意图')}
                    placeholder={tr(requiresIntent(c.type) ? '请填写意图名称或标识' : '适用意图，留空为全部')}
                    required={requiresIntent(c.type)}
                    value={c.whenIntent ?? ''}
                    maxLength={100}
                    onChange={(e) => edit(c.id, { whenIntent: e.target.value })}
                  />
                </label>
                <label className="field" style={{ minWidth: 0, flex: '1 1 154px' }}>
                  {tr('意图来源')}
                  <select
                    style={{ flex: 'none' }}
                    aria-label={tr('意图来源')}
                    value={sourceOf(c)}
                    onChange={(e) =>
                      edit(c.id, { intentSource: e.target.value as ReplyCheck['intentSource'] })
                    }
                  >
                    {Object.entries(sources).map(([k, v]) => (
                      <option key={k} value={k}>
                        {tr(v)}
                      </option>
                    ))}
                  </select>
                </label>
                {c.type === 'answer' && (
                  <label className="field" style={{ minWidth: 0, flex: '1 1 150px' }}>
                    {tr('匹配方式')}
                    <select
                      style={{ flex: 'none' }}
                      aria-label={tr('匹配方式')}
                      value={c.answerMode ?? 'exact'}
                      onChange={(e) => edit(c.id, { answerMode: e.target.value as ReplyCheck['answerMode'] })}
                    >
                      {Object.entries(matches).map(([k, v]) => (
                        <option key={k} value={k}>
                          {tr(v)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              {c.type === 'minLength' || c.type === 'maxLength' ? (
                <input
                  type="number"
                  required
                  aria-label={tr('字数要求')}
                  min={1}
                  max={99999}
                  value={c.value}
                  onChange={(e) => edit(c.id, { value: e.target.value })}
                />
              ) : c.type !== 'reference' ? (
                <label className="field">
                  {c.type === 'answer'
                    ? tr('标准答案或关键点')
                    : c.type === 'aiLabel'
                      ? tr('打标标准')
                      : null}
                  <textarea
                    required
                    rows={requiresIntent(c.type) ? 3 : 2}
                    maxLength={500}
                    aria-label={tr(
                      c.type === 'answer'
                        ? '标准答案或关键点'
                        : c.type === 'aiLabel'
                          ? '打标标准'
                          : '检查内容',
                    )}
                    placeholder={tr(
                      c.type === 'answer'
                        ? '每行一个答案或关键点，最多 20 行'
                        : c.type === 'aiLabel'
                          ? '填写标准答案和各标签的判断依据'
                          : c.type === 'ai'
                            ? '填写评分标准，说明满分与扣分条件'
                            : '每行一个短语，最多 20 个',
                    )}
                    value={c.value}
                    onChange={(e) => edit(c.id, { value: e.target.value })}
                  />
                </label>
              ) : null}
              {c.type === 'aiLabel' && <LabelOptions check={c} change={(patch) => edit(c.id, patch)} />}
              <div className="ev-actions">
                {c.type === 'ai' ? (
                  <label>
                    {tr('通过分数')}{' '}
                    <input
                      style={{ width: 78 }}
                      type="number"
                      min={0}
                      max={100}
                      required
                      value={c.threshold ?? ''}
                      onChange={(e) =>
                        edit(c.id, { threshold: e.target.value === '' ? undefined : Number(e.target.value) })
                      }
                    />
                  </label>
                ) : (
                  ['includes', 'excludes', 'reference', 'answer'].includes(c.type) && (
                    <label>
                      <input
                        type="checkbox"
                        checked={!!c.sensitive}
                        onChange={(e) => edit(c.id, { sensitive: e.target.checked })}
                      />{' '}
                      {tr('保留大小写和空格')}
                    </label>
                  )
                )}
                <label>
                  <input
                    type="checkbox"
                    checked={c.enabled !== false}
                    onChange={(e) => edit(c.id, { enabled: e.target.checked })}
                  />{' '}
                  {tr('启用')}
                </label>
              </div>
            </>
          ) : (
            <>
              <b>
                {c.name} · {tr(names[c.type])} {c.type === 'ai' ? '≥ ' + c.threshold : ''}{' '}
                {c.enabled === false ? tr('已停用') : ''}
              </b>
              <small>
                {c.whenIntent ? tr(sources[sourceOf(c)]) + ' · ' + c.whenIntent : tr('全部意图')}
                {c.type === 'answer' && ' · ' + tr(matches[c.answerMode ?? 'exact'])}
                {c.type === 'aiLabel' && ' · ' + tr('置信门槛') + ' ≥ ' + c.threshold + '%'}
                {c.sensitive && ' · ' + tr('保留大小写和空格')}
              </small>
              <p>{c.value}</p>
              {c.type === 'aiLabel' && <LabelOptions check={c} />}
            </>
          )}
        </div>
      ))}
    </section>
  )
}
