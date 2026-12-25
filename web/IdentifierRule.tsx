import { useId } from 'react'
import { identifierPrefix, type OntologyIdentifier as Rule } from '../ontology'
import { identifierLabels } from './ontologyLabels'
import { useT } from './i18n'

export const validRule = (rule: Rule) =>
  identifierPrefix.test(rule.prefix) && Number.isInteger(rule.digits) && rule.digits >= 1 && rule.digits <= 16
export const identifierPattern = (rule: Rule) => rule.prefix + '#'.repeat(rule.digits)

export function IdentifierRule({
  rule,
  previous,
  change,
}: {
  rule?: Rule
  previous?: Rule
  change: (rule?: Rule) => void
}) {
  const tr = useT()
  const hint = useId()
  return (
    <div className="ks-identifier">
      <label className="field">
        {tr('编号识别')}
        <select
          value={rule?.kind ?? ''}
          onChange={(e) => {
            const kind = e.target.value
            change(
              kind === 'order' || kind === 'product' ? { prefix: '', digits: 6, ...rule, kind } : undefined,
            )
          }}
        >
          <option value="">{tr('无编号规则')}</option>
          <option value="order">{tr(identifierLabels.order)}</option>
          <option value="product">{tr(identifierLabels.product)}</option>
        </select>
      </label>
      {rule ? (
        <>
          <label className="field">
            {tr('编号前缀')}
            <input
              value={rule.prefix}
              placeholder={rule.kind === 'order' ? 'ORD-' : 'MX-'}
              aria-describedby={hint}
              aria-invalid={!!rule.prefix && !validRule(rule)}
              maxLength={16}
              required
              autoComplete="off"
              spellCheck={false}
              onChange={(e) =>
                change({ ...rule, prefix: e.target.value.replace(/[a-z]/g, (c) => c.toUpperCase()) })
              }
            />
          </label>
          <label className="field">
            {tr('数字位数')}
            <select value={rule.digits} onChange={(e) => change({ ...rule, digits: Number(e.target.value) })}>
              {Array.from({ length: 16 }, (_, i) => (
                <option key={i}>{i + 1}</option>
              ))}
            </select>
          </label>
          <small id={hint} aria-live="polite">
            {validRule(rule) ? (
              <>
                <code>{identifierPattern(rule)}</code> · {tr('每个 # 表示一位数字。')}
              </>
            ) : (
              tr('前缀须以英文字母开头，可含字母、数字、下划线或短横线，最多 16 位。')
            )}
          </small>
        </>
      ) : (
        previous && <small role="status">{tr('保存后将清除编号规则，保留实体及其关系。')}</small>
      )}
    </div>
  )
}
