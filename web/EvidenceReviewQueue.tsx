import { useContext, useRef, useState } from 'react'
import { ListChecks } from 'lucide-react'
import type { TagCounts } from '../evidenceOntology'
import { EvidenceCaseReview, type CaseTarget } from './EvidenceCaseReview'
import { pendingGroups, stateLabels, type QueueSelection, type Scope, type TagFilter } from './evidenceQueue'
import { staleReport, TagReviewContext } from './evidenceReview'
import { useT } from './i18n'
import type { useEvidenceEntities } from './useEvidenceEntities'

type Progress = { saved: number; skipped: number; uncertain: number }
type Session = Progress & { entries: CaseTarget[]; selection: QueueSelection; cursor: number }
const filters = Object.keys(stateLabels) as TagFilter[]

export function TagSummary({ counts }: { counts: TagCounts }) {
  const tr = useT()
  return (
    <small className="ec-tag-counts">
      {(['stale', 'unreviewed', 'ignored', 'confirmed'] as const)
        .filter((status) => counts[status])
        .map((status) => tr(stateLabels[status]) + ' ' + counts[status])
        .join(' · ')}
    </small>
  )
}

export function EvidenceQueue({
  plan,
  entities,
  selection,
  scope,
  both,
  change,
}: {
  plan: { entries: CaseTarget[]; total: number }
  entities: ReturnType<typeof useEvidenceEntities>
  selection: QueueSelection
  scope: Scope
  both: boolean
  change: (filter: TagFilter, scope: Scope) => void
}) {
  const tr = useT()
  const { changed } = useContext(TagReviewContext)
  const [session, set] = useState<Session>()
  const [summary, report] = useState<Progress>()
  const start = useRef<HTMLButtonElement>(null)
  const status = useRef<HTMLSelectElement>(null)
  const { filter } = selection
  const item = session?.entries[session.cursor]
  // Keep a stable snapshot of sample IDs in rule order, including rows beyond
  // the first page. A successful write may remove the current row from view.
  function finish(progress: Progress) {
    set(undefined)
    report({ saved: progress.saved, skipped: progress.skipped, uncertain: progress.uncertain })
    entities.retry()
    if (progress.saved) changed()
    requestAnimationFrame(() => {
      const el = start.current?.disabled ? status.current : start.current
      if (el?.closest('dialog')?.open) el.focus({ preventScroll: true })
    })
  }

  function advance(current: Session, skip: boolean, stay = false) {
    const next = {
      ...current,
      cursor: current.cursor + (stay ? 0 : 1),
      saved: current.saved + Number(!skip),
      skipped: current.skipped + Number(skip),
    }
    if (next.cursor === next.entries.length) finish(next)
    else set(next)
  }

  return (
    <>
      {entities.index?.queue && (
        <div className="ec-queue" aria-busy={entities.loading}>
          <span className="ec-caption">{tr('本体标签')}</span>
          <select
            ref={status}
            aria-label={tr('本体标签状态')}
            value={filter}
            onChange={(e) => change(e.target.value as TagFilter, scope)}
          >
            {filters.map((key) => (
              <option key={key} value={key}>
                {tr(stateLabels[key])}
              </option>
            ))}
          </select>
          {both && (
            <select
              aria-label={tr('复核范围')}
              value={scope}
              onChange={(e) => change(filter, e.target.value as Scope)}
            >
              <option value="both">{tr('两侧标签')}</option>
              <option value="a">{tr('仅 A 侧')}</option>
              <option value="b">{tr('仅 B 侧')}</option>
            </select>
          )}
          {entities.loading ? (
            <small role="status">{tr('正在更新本体索引…')}</small>
          ) : (
            !entities.error &&
            filter !== 'confirmed' &&
            filter !== 'ignored' && (
              <small>
                {plan.total ? (
                  <>
                    {tr('复核队列')} ·{' '}
                    {plan.entries.length === 1 ? tr('1 个样本') : plan.entries.length + ' ' + tr('个样本')} ·{' '}
                    {plan.total === 1 ? tr('1 个待处理标签') : plan.total + ' ' + tr('个待处理标签')}
                  </>
                ) : (
                  tr('当前范围无待处理标签')
                )}
              </small>
            )
          )}
          <button
            type="button"
            ref={start}
            className="btn sm primary"
            aria-label={tr('连续复核')}
            disabled={!plan.total || !!entities.error || entities.loading}
            onClick={() => {
              report(undefined)
              set({ entries: plan.entries, selection, cursor: 0, skipped: 0, saved: 0, uncertain: 0 })
            }}
          >
            <ListChecks size={15} />
            {tr('连续复核')} · {plan.total}
          </button>
        </div>
      )}
      {summary && (
        <div className="ec-finished" role="status">
          {tr('本次复核')} · {tr('已保存操作')} {summary.saved} · {tr('已跳过样本')} {summary.skipped}
          {summary.uncertain > 0 && (
            <span>
              {tr('未收到有效回执，请核对复核轨迹')} · {summary.uncertain}
            </span>
          )}
          <button type="button" className="ev-link" onClick={() => report(undefined)}>
            {tr('收起')}
          </button>
        </div>
      )}
      {session && item && (
        <EvidenceCaseReview
          key={item.sample.id + ':' + session.saved}
          context={item}
          queue={{
            selection: session.selection,
            size: session.entries.length,
            position: session.cursor + 1,
            saved: session.saved,
            stale: entities.error === staleReport,
            skip: () => advance(session, true),
          }}
          onClose={() => finish(session)}
          onSaved={({ nodes, counts, groups }) => {
            entities.reviewed(item.sample.id, nodes, counts, true)
            advance(session, false, pendingGroups(groups, item.sample.id, session.selection).length > 0)
          }}
          onRefresh={(uncertain) => {
            if (uncertain) set({ ...session, uncertain: session.uncertain + 1 })
            entities.retry()
          }}
        />
      )}
    </>
  )
}
