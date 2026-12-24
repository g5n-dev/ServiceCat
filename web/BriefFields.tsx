import { useState } from 'react'
import type { PageProps } from './ui'
import type { IntentRule } from '../shared'
import type { SessionBrief } from '../sessionBrief'
import { useT } from './i18n'
import './session-brief.css'

export function handlesPolicy(user: PageProps['user']) {
  return user?.role === 'admin' || user?.role === 'operator'
}

export function cleanBrief(b: SessionBrief): SessionBrief {
  const note = b.note?.trim(),
    orderId = b.orderId?.trim()
  return {
    ...(note && { note }),
    ...(orderId && { orderId }),
    ...(b.intents?.length && { intents: b.intents }),
    ...(b.reviewAll && { reviewAll: true }),
    ...(b.disablePrefetch && { disablePrefetch: true }),
    ...(b.minConfidence != null && { minConfidence: b.minConfidence }),
  }
}

export function briefIssue(b: SessionBrief) {
  if (b.orderId && !/^[A-Za-z0-9][A-Za-z0-9_-]{2,36}$/.test(b.orderId))
    return '请输入 3–37 位订单号，以字母或数字开头，可含下划线和短横线。'
  if (
    b.minConfidence != null &&
    (!Number.isFinite(b.minConfidence) || b.minConfidence < 0 || b.minConfidence > 1)
  )
    return '置信度应在 0 到 1 之间。'
  return ''
}

type Fields = {
  value: SessionBrief
  change: (brief: SessionBrief) => void
  rules: IntentRule[]
  disabled: boolean
}

export function BriefFields({ value, change, rules, disabled }: Fields) {
  const tr = useT()
  const [showIntents, toggle] = useState(false)
  const selected = value.intents ?? []
  const names = new Map<string, string>()
  if (showIntents)
    for (const rule of rules) {
      if (rule.enabled && rule.type !== 'human.transfer') names.set(rule.type, rule.name)
    }
  // Keep an unavailable choice visible until the operator removes it. Silently
  // dropping the last choice would accidentally widen the scope to all intents.
  for (const type of selected) if (!names.has(type)) names.set(type, tr('当前不可用'))
  return (
    <fieldset className="sb-fields" disabled={disabled}>
      <label>
        {tr('内部备注')}
        <textarea
          rows={2}
          maxLength={300}
          placeholder={tr('仅供内部查看，不作为模型指令')}
          value={value.note ?? ''}
          onChange={(e) => change({ ...value, note: e.target.value })}
        />
      </label>
      <label>
        {tr('开场订单号')}
        <input
          value={value.orderId ?? ''}
          placeholder="SC20260519"
          maxLength={37}
          onChange={(e) => change({ ...value, orderId: e.target.value })}
        />
      </label>
      <small>{tr('仅在首次查订单或物流且未提供单号时使用，不授权写入。')}</small>
      <details onToggle={(e) => toggle(e.currentTarget.open)}>
        <summary>
          {tr('限定意图')} <span>{selected.length ? selected.length + ' / 32' : tr('不额外限制')}</span>
        </summary>
        <small>{tr('最多选择 32 项，转人工始终可用。')}</small>
        <div className="sb-intents">
          {showIntents &&
            [...names].map(([type, name]) => (
              <label key={type} className="sb-check">
                <input
                  type="checkbox"
                  checked={selected.includes(type)}
                  disabled={selected.length >= 32 && !selected.includes(type)}
                  onChange={(e) =>
                    change({
                      ...value,
                      intents: e.target.checked ? [...selected, type] : selected.filter((k) => k !== type),
                    })
                  }
                />
                <span>
                  {name} <code>{type}</code>
                </span>
              </label>
            ))}
        </div>
      </details>
      <label className="sb-threshold">
        {tr('最低置信度')}
        <input
          type="number"
          min="0"
          max="1"
          step="any"
          placeholder={tr('默认')}
          value={value.minConfidence ?? ''}
          onChange={(e) =>
            change({ ...value, minConfidence: e.target.value === '' ? undefined : e.target.valueAsNumber })
          }
        />
      </label>
      <small>{tr('可填 0 到 1。与工作区策略取更严格的值。')}</small>
      <label className="sb-check">
        <input
          type="checkbox"
          checked={!!value.reviewAll}
          onChange={(e) => change({ ...value, reviewAll: e.target.checked })}
        />
        {tr('所有工具均需审批')}
      </label>
      <label className="sb-check">
        <input
          type="checkbox"
          checked={!!value.disablePrefetch}
          onChange={(e) => change({ ...value, disablePrefetch: e.target.checked })}
        />
        {tr('禁用会话预取')}
      </label>
    </fieldset>
  )
}
