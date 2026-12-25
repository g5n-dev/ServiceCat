import { ArrowRight, GitMerge, Network, Search, Waves } from 'lucide-react'
import type { Match, RecallRank, SearchExplanation } from '../knowledge'
import { edgeLabels } from './ontologyLabels'
import { useT } from './i18n'
import './recall.css'

export function RecallSummary({ details }: { details: SearchExplanation }) {
  const tr = useT()
  const r = details.recall
  if (!r) return null
  const s = r.stages
  return (
    <div className="kr-lanes" aria-label={tr('召回与重排')} role="group">
      {(
        [
          [Search, '词法召回', r.lexical, s.lexicalMs],
          [Waves, '向量召回', r.vector, s.vectorMs],
          [Network, '图谱扩展', r.graph, s.graphMs],
          [GitMerge, '融合重排', r.merged, s.rerankMs],
        ] as const
      ).map(([Icon, label, n, ms], i) => (
        <div key={label} className="kr-lane">
          <Icon size={15} aria-hidden />
          <span>{tr(label)}</span>
          <strong>{n}</strong>
          <small>
            {i > 0 && i < 3 && r.restricted
              ? tr(r.restricted === 'paused' ? '暂停保护' : '别名约束')
              : ms.toFixed(2) + ' ms'}
          </small>
        </div>
      ))}
      <span className="kr-total">
        {tr('本地检索')} <b>{r.elapsedMs.toFixed(2)} ms</b>
      </span>
    </div>
  )
}

export function RecallRankDetails({ rank: r, hits }: { rank: RecallRank; hits?: Match[] }) {
  const tr = useT()
  const path = r.graph
  const from = path?.anchor || (path?.seed && hits?.find((x) => x.entityId === path.seed)?.title)
  return (
    <div className="kr-rank">
      {r.lexical && (
        <span>
          {tr('词法召回')} #{r.lexical}
        </span>
      )}
      {r.vector && (
        <span>
          {tr('向量召回')} #{r.vector} · {r.cosine?.toFixed(3)}
        </span>
      )}
      {path && (
        <span className="kr-path">
          <Network size={13} />
          {from || tr('关联文档')}
          {path.relations.map((type, i) => (
            <span key={i}>
              <ArrowRight size={12} />
              {tr(edgeLabels[type as keyof typeof edgeLabels] ?? type)}
            </span>
          ))}
          {path.truncated && <em>{tr('已限制扩展')}</em>}
          {path.ambiguous && <em>{tr('存在歧义')}</em>}
        </span>
      )}
      {r.exact && <span>{tr('精确匹配')}</span>}
      <strong>
        {tr('重排分')} {r.final.toFixed(2)}
      </strong>
    </div>
  )
}
