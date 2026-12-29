import { ArrowRight, Crosshair } from 'lucide-react'
import type { State } from '../shared'
import { slotLabel } from './dialogueEntities'
import type { Reading, Change } from './dialogueTimeline'
import { useT } from './i18n'

type Translate = (s: string) => string
export function displayReading(value: Reading, state: State, tr: Translate) {
  if (!value.type) return tr('预判已撤回')
  if (value.labels?.length) return value.labels.map(tr).join(' / ')
  if (value.inquiry) return tr('查询进度')
  if (value.type === 'unknown') return tr('未匹配')
  const rule = state.rules.find((r) => (value.ruleId ? r.id === value.ruleId : r.type === value.type))
  return rule?.name ?? value.type
}
export const sourceNames = { rules: '规则匹配', model: '模型识别', both: '规则和模型' }
export function slotValue(value: string | number, tr: Translate) {
  if (typeof value === 'number') return tr('已识别') + ' · v' + value
  if (value === 'not_shipped') return tr('未发货')
  if (value === 'shipped') return tr('已发货')
  return value
}

export function SlotList({
  changes,
  located,
  animate = false,
}: {
  changes: Change[]
  located?: string
  animate?: boolean
}) {
  const tr = useT()
  if (!changes.length) return null
  return (
    <dl className="is-slots" aria-label={tr('槽位变化')}>
      {changes.map(({ name, kind, after, before }) => (
        <div
          key={name}
          data-change={kind}
          data-located={name === located || undefined}
          data-bound={typeof after === 'string' ? name : undefined}
          data-lit={animate || undefined}
        >
          <dt>
            {name === located && <Crosshair size={13} role="img" aria-label={tr('原话定位')} />}
            {tr(slotLabel(name))}
          </dt>
          <dd key={JSON.stringify([kind, before, after])}>
            {before !== undefined && before !== after && (
              <>
                <s>{slotValue(before, tr)}</s>
                {after !== undefined && <ArrowRight size={12} aria-hidden />}
              </>
            )}
            {after !== undefined && <b>{slotValue(after, tr)}</b>}
          </dd>
          <span>{tr(kind)}</span>
        </div>
      ))}
    </dl>
  )
}
