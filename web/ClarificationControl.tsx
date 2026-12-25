import { MessageCircleQuestion, RotateCcw } from 'lucide-react'
import { useState } from 'react'
import { defaultClarification, type Clarification } from '../clarification'
import { useT } from './i18n'
import { Toggle } from './StudioControls'
import './clarification.css'

const causes = {
  low: '语音置信度过低',
  conflict: '语音候选不一致',
  choice: '多项业务待选择',
  collision: '同一说法命中多项业务',
  slots: '订单号或地址不唯一',
  competing: '多项变更待确认',
} satisfies Record<Exclude<keyof Clarification, 'minConfidence' | 'mergeReads'>, string>
type Reason = keyof typeof causes
const reasons = Object.keys(causes) as Reason[]
const invalid = (text: string) => !text.trim() || text.trim().length > 240
const badScore = (n: number) => !(n >= 0 && n <= 1)

export function clarificationIssue(config?: Clarification) {
  if (!config) return
  if (badScore(config.minConfidence)) return '最低 ASR 置信度须在 0 到 1 之间。'
  if (reasons.some((key) => invalid(config[key]))) return '每条消歧话术须为 1 到 240 个字符，首尾空格不计。'
}

export function savedClarification(config?: Clarification) {
  if (!config) return
  const copy = { ...config }
  for (const reason of reasons) copy[reason] = copy[reason].trim()
  return copy
}

export function ClarificationControl({
  value = defaultClarification,
  onChange,
}: {
  value?: Clarification
  onChange: (next: Clarification) => void
}) {
  const tr = useT()
  const [reason, select] = useState<Reason>(() => reasons.find((key) => invalid(value[key])) ?? 'low')
  const text = value[reason]
  const change = (patch: Partial<Clarification>) => onChange({ ...value, ...patch })
  return (
    <div className="clarification-control">
      <section className="clarification-policy">
        <label>
          {tr('最低 ASR 置信度')}
          <input
            type="number"
            min={0}
            max={1}
            step="any"
            inputMode="decimal"
            required
            value={Number.isFinite(value.minConfidence) ? value.minConfidence : ''}
            aria-invalid={badScore(value.minConfidence)}
            onChange={(e) => change({ minConfidence: e.currentTarget.valueAsNumber })}
          />
        </label>
        <p className="st-muted">{tr('低于阈值时请客户重说。识别服务未提供分数时跳过此项。')}</p>
        <Toggle checked={value.mergeReads} onChange={(mergeReads) => change({ mergeReads })}>
          {tr('合并等价的只读查询')}
        </Toggle>
        <p className="st-muted">{tr('仅当语音候选指向同一个订单或物流查询时合并，变更请求仍需确认。')}</p>
      </section>
      <label className="field">
        {tr('消歧原因')}
        <select value={reason} onChange={(e) => select(e.target.value as Reason)}>
          {reasons.map((key) => (
            <option value={key} key={key}>
              {tr(causes[key])}
              {invalid(value[key]) ? ' · ' + tr('待修正') : ''}
            </option>
          ))}
        </select>
      </label>
      <div className="clarification-script">
        <div>
          <b>{tr('追问内容')}</b>
          <button
            type="button"
            className="st-link"
            disabled={text === defaultClarification[reason]}
            onClick={() => change({ [reason]: defaultClarification[reason] })}
          >
            <RotateCcw size={13} />
            {tr('还原此条默认话术')}
          </button>
        </div>
        <textarea
          aria-label={tr('追问内容')}
          rows={3}
          required
          value={text}
          aria-invalid={invalid(text)}
          onChange={(e) => change({ [reason]: e.target.value })}
        />
        <div className="st-muted">
          {tr('按原文发送，不替换变量。')}
          <small>{text.trim().length} / 240</small>
        </div>
      </div>
      <section className="clarification-preview" key={reason}>
        <strong>
          <MessageCircleQuestion size={15} />
          {tr('话术预览')}
        </strong>
        <p dir="auto">{text.trim() || tr('请填写追问内容')}</p>
      </section>
      <p className="st-muted">{tr('适用于级联语音和文本规则。纯 Realtime 对话由语音服务商控制。')}</p>
    </div>
  )
}
