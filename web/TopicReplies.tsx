import { useId, useRef } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import {
  topicPresets,
  topicVariantLimit,
  topicVariantKey,
  type TopicConfig,
  type TopicAction,
} from '../topic'
import { useT } from './i18n'

// Preserve legacy single-reply objects, but send [] after the last extra
// reply is removed so a merge on the server also clears the previous list.
export function replyPatch(config: TopicConfig, kind: TopicAction, lines: string[]): Partial<TopicConfig> {
  const field = kind === 'boundary' ? 'boundaryVariants' : 'redirectVariants'
  return {
    [kind]: lines[0],
    ...((config[field] !== undefined || lines.length > 1) && { [field]: lines.slice(1) }),
  }
}

type Props = {
  kind: TopicAction
  lines: string[]
  index: number
  select: (index: number) => void
  change: (lines: string[]) => void
}

export function TopicReplies({ kind, lines, index, select, change }: Props) {
  const tr = useT()
  const id = useId()
  const box = useRef<HTMLTextAreaElement>(null)
  const label = tr(kind === 'boundary' ? '边界话术' : '引导话术')
  const action = (text: string) => label + ' · ' + text
  const text = lines[index]
  const full = lines.length >= topicVariantLimit
  const keys = lines.map(topicVariantKey)
  const invalid = (i: number) => !keys[i] || keys.indexOf(keys[i]) !== i || lines[i].trim().length > 500
  function add(line: string) {
    change([...lines, line])
    select(lines.length)
    box.current?.focus()
  }
  function move(to: number) {
    change(lines.with(index, lines[to]).with(to, text))
    select(to)
  }
  function remove() {
    change(lines.filter((_, i) => i !== index))
    select(Math.min(index, lines.length - 2))
  }
  function insert(token: string) {
    const input = box.current!
    const next = text.slice(0, input.selectionStart) + token + text.slice(input.selectionEnd)
    const cursor = input.selectionStart + token.length
    input.focus()
    if (next.length > 500) return
    change(lines.with(index, next))
    requestAnimationFrame(() => input.setSelectionRange(cursor, cursor))
  }
  return (
    <section className="topic-replies">
      <div className="topic-line">
        <label htmlFor={id}>{label}</label>
        <small>
          {lines.length} / {topicVariantLimit}
        </small>
        <div className="topic-add">
          {topicPresets.map((preset) => {
            const line = preset[kind]
            const name = tr('加入{style}').replace('{style}', tr(preset.label))
            return (
              <button
                key={preset.label}
                type="button"
                aria-label={action(name)}
                title={line}
                disabled={full || keys.includes(topicVariantKey(line))}
                onClick={() => add(line)}
              >
                <Plus size={13} aria-hidden />
                {tr(preset.label)}
              </button>
            )
          })}
          <button
            type="button"
            className="topic-blank"
            disabled={full}
            aria-label={tr('{group} · 新增').replace('{group}', label)}
            onClick={() => add('')}
          >
            <Plus size={13} aria-hidden />
            {tr('新增空白')}
          </button>
        </div>
      </div>
      <div className="topic-line">
        <div className="topic-steps">
          {lines.map((line, i) => (
            <button
              key={i}
              type="button"
              aria-controls={id}
              aria-pressed={i === index}
              aria-label={action(tr('第 {n} 条').replace('{n}', String(i + 1)))}
              data-invalid={invalid(i) || undefined}
              title={line || tr('话术不能为空')}
              onClick={() => select(i)}
            >
              {i + 1}
            </button>
          ))}
        </div>
        <div className="topic-move">
          <button
            type="button"
            aria-label={action(tr('上移'))}
            title={tr('上移')}
            disabled={index === 0}
            onClick={() => move(index - 1)}
          >
            <ArrowUp size={14} />
          </button>
          <button
            type="button"
            aria-label={action(tr('下移'))}
            title={tr('下移')}
            disabled={index === lines.length - 1}
            onClick={() => move(index + 1)}
          >
            <ArrowDown size={14} />
          </button>
          <button
            type="button"
            aria-label={action(tr('删除'))}
            title={tr('删除')}
            disabled={lines.length === 1}
            onClick={remove}
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>
      <textarea
        id={id}
        ref={box}
        rows={2}
        maxLength={500}
        required
        aria-invalid={invalid(index)}
        value={text}
        onChange={(e) => change(lines.with(index, e.target.value))}
      />
      <div className="topic-line">
        {(['{topic}', '{next}'] as const).map((token) => {
          const name = tr(token === '{topic}' ? '插入 {topic}' : '插入 {next}')
          return (
            <button
              key={token}
              className="st-link"
              type="button"
              onClick={() => insert(token)}
              aria-label={action(name)}
            >
              {name}
            </button>
          )
        })}
        <small className="topic-length">{text.length} / 500</small>
      </div>
    </section>
  )
}
