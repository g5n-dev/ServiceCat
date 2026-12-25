import { ArrowDown } from 'lucide-react'
import type { CustomerContext, Match } from '../knowledge'
import { useT } from './i18n'
import { identifierLabels } from './ontologyLabels'

const statusLabels = {
  covered: '已覆盖',
  missing: '未覆盖',
  conflict: '发现冲突',
  review: '需人工核对',
} satisfies Record<CustomerContext['topics'][number]['status'], string>

function reveal(id: string) {
  const passage = document.getElementById(id)
  passage?.focus({ preventScroll: true })
  passage?.scrollIntoView({ block: 'center' })
}

// Topic coverage is a retrieval diagnostic. It does not grade the reply.
// A topic can point to several documents, including conflicting ones.
export function QuestionCoverage({
  context,
  hits,
  prefix,
}: {
  context: CustomerContext
  hits: Match[]
  prefix: string
}) {
  const tr = useT()
  const entities = context.entities ?? []
  return (
    <>
      {!!entities.length && (
        <section aria-label={tr('编号识别')} className="ke-context">
          <h3>{tr('编号识别')}</h3>
          <ul>
            {entities.map(({ name, kind, ambiguous }, i) => (
              <li key={i} data-status={ambiguous ? 'review' : 'covered'}>
                <strong>{name}</strong>
                <span>{tr(identifierLabels[kind])}</span>
                {ambiguous && <b>{tr('存在歧义')}</b>}
              </li>
            ))}
          </ul>
          {entities.some((e) => e.ambiguous) && <p role="status">{tr('编号含义存在冲突，请先核对用途。')}</p>}
        </section>
      )}
      {context.total > 0 && (
        <section aria-label={tr('问题覆盖')} className="ke-context">
          <header>
            <h3>{tr('问题覆盖')}</h3>
            <b>
              {context.covered} / {context.total}
            </b>
            {context.expanded > 0 && (
              <small>
                {tr('补充召回')} +{context.expanded}
              </small>
            )}
          </header>
          {context.truncated && <p role="status">{tr('仅展示部分问题和来源，请检查遗漏。')}</p>}
          <ol>
            {context.topics.map((topic, i) => (
              <li key={i} data-status={topic.status}>
                <b>{tr(statusLabels[topic.status])}</b>
                <strong>{tr(topic.label)}</strong>
                {topic.hits.map((index) => {
                  const hit = hits[index]
                  if (!hit) return null
                  const id = prefix + index
                  return (
                    <button
                      key={index}
                      type="button"
                      aria-controls={id}
                      title={tr('定位命中片段')}
                      onClick={() => reveal(id)}
                    >
                      <span>
                        #{index + 1} · {hit.title}
                      </span>
                      <ArrowDown size={13} aria-hidden />
                    </button>
                  )
                })}
              </li>
            ))}
          </ol>
        </section>
      )}
    </>
  )
}
