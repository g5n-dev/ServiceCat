import { ArrowUpRight, ChevronDown } from 'lucide-react'
import type { EvidenceCheck, Match, SearchExplanation } from '../knowledge'
import { useT } from './i18n'
import { openKnowledgeHit } from './KnowledgeHit'
import { GraphPath, PassageLocation } from './RecallRankDetails'
import './answer-evidence.css'

const verdicts = {
  supported: '有文本依据',
  conflict: '发现冲突',
  insufficient: '文本依据不足',
  review: '需人工核对',
} satisfies Record<EvidenceCheck['verdict'], string>
const reviews = {
  scope: '陈述与问题的适用范围不一致。',
  ambiguous: '召回结果存在歧义。',
  paused: '相关资料已暂停使用。',
  partial: '仅召回了部分段落，请查看完整原文。',
  coverage: '未覆盖问题的全部主题。',
} satisfies Record<NonNullable<EvidenceCheck['reason']>, string>
const labels = {
  ...verdicts,
  action: '需核实执行结果',
  sensitive: '含敏感信息',
} satisfies Record<EvidenceCheck['claims'][number]['status'] | 'review', string>

function Citation({
  hits,
  source,
}: {
  hits: Match[]
  source: EvidenceCheck['claims'][number]['evidence'][number]
}) {
  const tr = useT()
  const hit = hits[source.hit]
  const graph = hit.retrieval?.graph
  return (
    <button
      type="button"
      className="ke-source"
      title={tr('追溯线上原文')}
      data-relation={source.relation}
      onClick={() => openKnowledgeHit(hit)}
    >
      <span>
        <b>{tr(source.relation === 'supports' ? '支持' : '相悖')}</b>
        <span>
          #{source.hit + 1} · {tr(hit.scope === 'platform' ? '平台知识' : '租户知识')} · {hit.title}
        </span>
        <ArrowUpRight size={15} aria-label={tr('追溯线上原文')} />
      </span>
      <PassageLocation location={hit.location} />
      {graph && <GraphPath path={graph} hits={hits} compact />}
      <q>{source.quote}</q>
    </button>
  )
}

export function AnswerEvidence({
  result,
  check,
  candidate,
}: {
  result: SearchExplanation
  check: EvidenceCheck
  candidate: boolean
}) {
  const tr = useT()
  const { hits } = result
  const { total, supported, claims, truncated } = check
  // The search view checks publication freshness. A missing reference must
  // never be followed through a title match or an external candidate.
  if (
    claims.some((claim) =>
      claim.evidence.some(
        ({ hit }) => !Number.isSafeInteger(hit) || !hits[hit]?.entityId || !hits[hit]?.liveRevision,
      ),
    )
  )
    return (
      <p role="alert" className="kb-pause-note">
        {tr('缺少可追溯的线上版本，请重新检索。')}
      </p>
    )
  const verdict =
    check.verdict === 'supported' &&
    (result.semanticReview ||
      result.context?.entities?.some((entry) => entry.ambiguous) ||
      truncated ||
      !total)
      ? 'review'
      : check.verdict
  return (
    <section className="ke-audit" aria-label={tr('回复依据核验')} data-verdict={verdict}>
      <details open={candidate || verdict !== 'supported'}>
        <summary>
          <strong>{tr(candidate ? '候选回复核验' : '命中片段自检')}</strong>
          <b role="status">{tr(verdicts[verdict])}</b>
          <span>
            {tr('有依据的陈述')} {supported} / {total}
          </span>
          <ChevronDown aria-hidden size={16} />
        </summary>
        <p>{tr('仅比对本次召回的线上文本。相同表述不能独立证明事实或业务执行结果。')}</p>
        {check.reason && <p role="status">{tr(reviews[check.reason])}</p>}
        {truncated && <p role="status">{tr('仅检查了部分内容，请人工核对其余陈述。')}</p>}
        <ol>
          {claims.map((claim, i) => (
            <li key={i} data-status={claim.status}>
              <div>
                <b>{tr(labels[claim.status])}</b>
                {claim.text}
              </div>
              {claim.evidence.map((source, j) => (
                <Citation key={j} hits={hits} source={source} />
              ))}
            </li>
          ))}
        </ol>
      </details>
    </section>
  )
}
