import { useState } from 'react'
import { ArrowRight, Crosshair, LockKeyhole } from 'lucide-react'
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

type Candidates = NonNullable<Reading['plan']>
export function candidateName(item: Candidates['items'][number], state: State, tr: Translate) {
  return item.type === '查询进度'
    ? tr(item.type)
    : item.type === 'unknown'
      ? tr('未匹配')
      : state.rules.find((r) => r.type === item.type)?.name || item.type
}
export function CandidatePlan({
  plan,
  state,
  changed,
}: {
  plan: Candidates
  state: State
  changed?: boolean
}) {
  const tr = useT()
  const title = tr('候选意图与优先级')
  const [picked, pick] = useState<number>()
  const chain: number[] = []
  const choice = picked !== undefined ? plan.items[picked] : undefined
  if (choice && picked !== undefined) {
    let current: number | undefined = picked
    while (current !== undefined) {
      chain.unshift(current)
      const parent: number | undefined = plan.items[current].parent
      current = parent && parent <= current ? parent - 1 : undefined
    }
  }
  const dependencies = chain
    .map(
      (n) =>
        candidateName(plan.items[n], state, tr) +
        (plan.items[n].approval ? ' (' + tr('预计需审批') + ')' : ''),
    )
    .join(' → ')
  return (
    <div className="is-candidates" role="group" aria-label={title}>
      <span>{tr(changed ? '候选变化' : '预计顺序')}</span>
      {plan.items.map((item, n) => {
        const name = candidateName(item, state, tr)
        const detail = [
          name,
          item.approval && tr('预计需审批'),
          item.priority !== undefined && tr('优先级') + ' ' + item.priority,
          item.parent && tr('前置') + ' #' + item.parent,
          item.missing && tr('待补充') + ' ' + tr(slotLabel(item.missing)),
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          <button
            className="is-candidate"
            type="button"
            key={n + '/' + detail}
            title={detail}
            aria-label={detail}
            aria-pressed={picked === n}
            data-path={chain.includes(n) || undefined}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick(n === picked ? undefined : n)}
          >
            <b>{n + 1}</b> {name}
            {item.approval && <LockKeyhole size={12} aria-hidden />}
            {item.priority !== undefined && (
              <span>
                {tr('优先级')} {item.priority}
              </span>
            )}
            {item.parent && (
              <span>
                {tr('前置')} #{item.parent}
              </span>
            )}
            {item.missing && (
              <span>
                {tr('待补充')} {tr(slotLabel(item.missing))}
              </span>
            )}
          </button>
        )
      })}
      {plan.count > plan.items.length && (
        <span>{tr('另有 {n} 项').replace('{n}', String(plan.count - plan.items.length))}</span>
      )}
      {choice && (
        <span className="is-lineage" key={picked}>
          <strong>{tr(choice.parent ? '预计前置路径' : '无前置意图')}</strong>
          <span>{dependencies}</span>
        </span>
      )}
    </div>
  )
}
