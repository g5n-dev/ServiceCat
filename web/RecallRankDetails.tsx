import { ArrowLeft, ArrowRight, GitMerge, Network, Search, Waves } from 'lucide-react'
import type { GraphCandidate, Match, RecallRank, SearchExplanation } from '../knowledge'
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

export function PassageLocation({ location }: { location?: Partial<NonNullable<Match['location']>> }) {
  const tr = useT()
  if (!Number.isInteger(location?.paragraph) || !location?.paragraph) return null
  const { headings, paragraph, partial, start, end } = location
  const offset =
    Number.isInteger(start) && Number.isInteger(end)
      ? tr('原文偏移') + ' · UTF-16 [' + start + ', ' + end + ')'
      : undefined
  return (
    <span className="ke-location" title={offset}>
      {Array.isArray(headings) && headings.length > 0 && <>{headings.join(' › ')} · </>}
      {tr('第 {n} 段').replace('{n}', String(paragraph))}
      {partial && <> · {tr('部分段落')}</>}
    </span>
  )
}

export function GraphPath({
  path,
  hits,
  compact,
}: {
  path: GraphCandidate
  hits?: Pick<Match, 'title' | 'entityId'>[]
  compact?: boolean
}) {
  const tr = useT()
  const from = path.anchor || (path.seed && hits?.find((x) => x.entityId === path.seed)?.title)
  const target = hits?.find((x) => x.entityId === path.entityId)?.title
  return (
    <span className={compact ? 'ke-graph' : 'kr-path'}>
      <Network size={13} aria-hidden />
      {from || tr('关联文档')}
      {path.relations.map((type, i) => {
        const reverse = path.reverse?.[i]
        const Arrow = reverse ? ArrowLeft : ArrowRight
        const next = i === path.relations.length - 1 ? target : path.via
        return (
          <span key={i} title={tr(reverse ? '反向关系' : '正向关系')}>
            <Arrow size={12} aria-label={tr(reverse ? '反向关系' : '正向关系')} />
            {tr(edgeLabels[type as keyof typeof edgeLabels] ?? type)}
            {next && (
              <>
                <Arrow size={12} aria-hidden />
                {next}
              </>
            )}
          </span>
        )
      })}
      {path.truncated && <em>{tr('已限制扩展')}</em>}
      {path.ambiguous && <em>{tr('存在歧义')}</em>}
    </span>
  )
}

export function RecallRankDetails({ rank: r, hits }: { rank: RecallRank; hits?: Match[] }) {
  const tr = useT()
  const path = r.graph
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
      {path && <GraphPath path={path} hits={hits} />}
      {r.exact && <span>{tr('精确匹配')}</span>}
      <strong>
        {tr('重排分')} {r.final.toFixed(2)}
      </strong>
    </div>
  )
}
