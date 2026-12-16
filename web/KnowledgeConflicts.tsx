import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { BookOpen, FileText, GitCompareArrows, Pencil, Search } from 'lucide-react'
import type { LibraryView, KnowledgeScope, Match } from '../knowledge'
import type { CaseScope } from '../ruleCases'
import {
  countCitations,
  type CitationCounts,
  scanDifferences,
  type Difference,
  type DifferenceEntry,
} from '../knowledgeDifferences'
import { navigateHash, seedVisitState, useVisitState } from './navigation'
import { useT } from './i18n'
import { Modal, type PageProps } from './ui'
import { knowledgeDate, publicationAge } from './KnowledgeReview'
import { openKnowledgeHit } from './KnowledgeHit'
import './knowledge-conflicts.css'

export function KnowledgeCasesLink({
  hit,
  issues,
}: {
  issues?: number
  hit: Pick<Match, 'scope' | 'id' | 'entityId' | 'liveRevision'>
}) {
  const tr = useT()
  const { entityId, scope, id, liveRevision } = hit
  if (!entityId || !liveRevision) return null
  return (
    <button
      type="button"
      className={issues ? 'kc-issues' : 'btn sm'}
      onClick={() => {
        navigateHash('quality?tab=metrics')
        seedVisitState('case.scope', {
          kind: 'ontology',
          key: entityId,
          citation: { source: scope, ref: id, liveRevision },
        } satisfies CaseScope)
        if (issues) seedVisitState('case.review', 'issue')
      }}
    >
      {issues ? (
        <>Badcase {issues}</>
      ) : (
        <>
          <BookOpen size={14} />
          {tr('引用案例')}
        </>
      )}
    </button>
  )
}

type Props = { library: LibraryView; scope: KnowledgeScope }
function useDifferences(library: LibraryView, scope: KnowledgeScope) {
  const [result, set] = useState<Props & { groups: Difference[] }>()
  useEffect(() => {
    const scan = scanDifferences(library, scope)
    let timer: number
    function next() {
      const until = performance.now() + 6
      do {
        const step = scan.next()
        if (step.done) {
          set({ library, scope, groups: step.value })
          return
        }
      } while (performance.now() < until)
      timer = window.setTimeout(next, 0)
    }
    timer = window.setTimeout(next, 0)
    return () => {
      clearTimeout(timer)
      scan.return([])
    }
  }, [library, scope])
  return result?.library === library && result.scope === scope ? result.groups : undefined
}
const scopeText = (scope: KnowledgeScope) => (scope === 'tenant' ? '租户知识' : '平台知识')
const versionKey = (item: DifferenceEntry) => item.scope + '/' + item.entityId + '/' + item.liveRevision
const normalized = (s: string) => s.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()

function Source({
  item,
  counts,
  canEdit,
  options,
  choose,
  side,
}: {
  item: DifferenceEntry
  counts?: CitationCounts
  canEdit: boolean
  options: DifferenceEntry[]
  choose: (key: string) => void
  side: string
}) {
  const tr = useT()
  const { days, period: cycle, due, paused } = publicationAge(item, item.doc, Date.now())!
  return (
    <article className="kc-doc" aria-label={side}>
      <div className="kc-row">
        <span className="tag">{tr(scopeText(item.scope))}</span>
        <span className={'tag ' + (due ? 'orange' : 'green')}>
          {tr(paused ? '已暂停召回' : due ? '到期复核' : '周期内')}
        </span>
      </div>
      <h4 className="kc-title">{item.doc.title}</h4>
      {options.length > 1 ? (
        <select aria-label={side} value={versionKey(item)} onChange={(e) => choose(e.target.value)}>
          {options.map((x) => (
            <option key={versionKey(x)} value={versionKey(x)}>
              {tr(scopeText(x.scope))} · {x.id} · {x.amount}
            </option>
          ))}
        </select>
      ) : (
        <code>{item.id}</code>
      )}
      <div className="kc-quote">
        <strong>{item.amount}</strong>
        <blockquote>
          {item.before}
          <mark>{item.amount}</mark>
          {item.after}
        </blockquote>
        {item.modified && <small>{tr('有新草稿，以上为线上版本。')}</small>}
        {paused && <small>{tr('此版本仍可核查，复核前不参与新回复检索。')}</small>}
      </div>
      <dl>
        <div>
          <dt>{tr('来源更新日期')}</dt>
          <dd>{item.doc.sourceUpdatedAt ? knowledgeDate(item.doc.sourceUpdatedAt) : tr('未填写')}</dd>
        </div>
        <div>
          <dt>{tr('正文生效')}</dt>
          <dd>{knowledgeDate(item.publishedAt!)}</dd>
        </div>
        <div>
          <dt>{tr('上次复核')}</dt>
          <dd>{item.verifiedAt ? knowledgeDate(item.verifiedAt) : '—'}</dd>
        </div>
        <div>
          <dt>{tr('已过天数 / 复核周期')}</dt>
          <dd>
            {days} / {cycle} {tr('天')}
          </dd>
        </div>
      </dl>
      <div className="kc-usage">
        <span>
          {tr('引用轮次')} <b>{counts?.total ?? 0}</b> · {tr('当前版')} <b>{counts?.current ?? 0}</b>
        </span>
        {!!counts?.issues && <KnowledgeCasesLink hit={item} issues={counts.issues} />}
      </div>
      <div className="kc-actions">
        <button className="btn sm" onClick={() => openKnowledgeHit(item)}>
          <FileText size={14} />
          {tr('查看原文')}
        </button>
        <KnowledgeCasesLink hit={item} />
        {canEdit && (
          <button className="btn sm" onClick={() => openKnowledgeHit(item, 'edit')}>
            <Pencil size={14} />
            {tr('编辑知识')}
          </button>
        )}
      </div>
    </article>
  )
}

type Choice = { key: string; left?: string; right?: string }
export function KnowledgeConflicts({ library, scope, state }: Props & Pick<PageProps, 'state'>) {
  const tr = useT()
  const groups = useDifferences(library, scope)
  const [open, show] = useVisitState('kb.conflicts.open', false)
  const [filter, search] = useVisitState('kb.conflicts.filter', '')
  const [choice, select] = useVisitState<Choice | undefined>('kb.conflicts.choice', undefined)
  const [limit, more] = useVisitState('kb.conflicts.limit', 30)
  const { sessions, tasks, badCases } = state
  const counts = useMemo(
    () => (open && groups?.length ? countCitations(groups, { sessions, tasks, badCases }) : undefined),
    [open, groups, sessions, tasks, badCases],
  )
  const needle = normalized(filter)
  const matching =
    !open || !needle
      ? groups
      : groups?.filter(
          (g) =>
            [g.title, g.field, tr(g.kind)].some((s) => normalized(s).includes(needle)) ||
            g.items.some(
              (x) => normalized(x.doc.title).includes(needle) || x.id.toLowerCase().includes(needle),
            ),
        )
  const current = choice ? matching?.find((g) => g.key === choice.key) : matching?.[0]
  const options = current?.items ?? []
  const left = choice?.left ? options.find((x) => versionKey(x) === choice.left) : options[0]
  const others = open ? options.filter((x) => x.value !== left?.value) : []
  const right = choice?.right ? others.find((x) => versionKey(x) === choice.right) : others[0]
  // A search or a scan finishing after the dialog opens can select the
  // first pair implicitly. Pin both versions before a user follows a link.
  useLayoutEffect(() => {
    if (open && !choice && current && left && right)
      select({ key: current.key, left: versionKey(left), right: versionKey(right) })
  }, [open, choice, current, left, right, select])
  const description = (group: Difference) => [group.field, tr(group.kind)].filter(Boolean).join(' · ')
  function choose(group: Difference, base = group.items[0]) {
    const other = group.items.find((x) => x.value !== base.value)!
    select({ key: group.key, left: versionKey(base), right: versionKey(other) })
  }
  return (
    <>
      <button
        className="btn kc-open"
        aria-label={tr('同题核查')}
        title={tr('核对本库与共享知识中的数值差异')}
        onClick={() => show(true)}
      >
        <GitCompareArrows size={15} />
        {tr('同题核查')} <span className={groups?.length ? 'kc-count' : ''}>{groups?.length ?? '…'}</span>
      </button>
      {open && (
        <Modal
          width={1000}
          title={tr('同题知识核查')}
          onClose={() => {
            show(false)
            select(undefined)
            search('')
            more(30)
          }}
        >
          <div className="kc">
            <p>
              {tr(
                '核对同标题或同一产品保修与质保条款中的数值。只比较同句条件相符的已发布内容，修订前请查阅原文。',
              )}
            </p>
            {!groups ? (
              <div className="kc-empty" role="status">
                {tr('正在核对线上知识…')}
              </div>
            ) : !groups.length ? (
              <div className="kc-empty" role="status">
                {tr('未发现可对照的时长、金额或百分比差异。')}
              </div>
            ) : (
              <div className="kc-body">
                <aside>
                  <label>
                    <Search size={14} />
                    <input
                      type="search"
                      aria-label={tr('搜索差异')}
                      placeholder={tr('标题、字段或文档编号')}
                      value={filter}
                      onChange={(e) => {
                        search(e.target.value)
                        select(undefined)
                        more(30)
                      }}
                    />
                  </label>
                  <div className="kc-list">
                    {matching?.slice(0, limit).map((group) => (
                      <button key={group.key} aria-pressed={group === current} onClick={() => choose(group)}>
                        <b>{group.title}</b>
                        <span>
                          {description(group)} · {group.items.length} {tr('篇')}
                        </span>
                      </button>
                    ))}
                    {!!matching && matching.length > limit && (
                      <button onClick={() => more(limit + 30)}>{tr('加载更多')}</button>
                    )}
                  </div>
                </aside>
                {current && left && right ? (
                  <section>
                    <h3>{current.title}</h3>
                    <div className="kc-context">
                      {description(current)} · {tr('仅展示取值不同的对照文档')}
                    </div>
                    <div className="kc-pair">
                      <Source
                        item={left}
                        counts={counts?.get(left.entityId)}
                        options={options}
                        side={tr('基准文档')}
                        canEdit={left.scope === 'tenant' || library.canManagePlatform}
                        choose={(key) =>
                          choose(
                            current,
                            options.find((x) => versionKey(x) === key),
                          )
                        }
                      />
                      <Source
                        item={right}
                        counts={counts?.get(right.entityId)}
                        options={others}
                        side={tr('对照文档')}
                        canEdit={right.scope === 'tenant' || library.canManagePlatform}
                        choose={(key) => select({ key: current.key, left: versionKey(left), right: key })}
                      />
                    </div>
                    <p className="kc-note">
                      {tr('仅统计本租户的实际查询轮次。Badcase 包括旧版引用，需逐轮核实原因。')}
                    </p>
                  </section>
                ) : (
                  <div className="kc-empty" role="status">
                    {choice ? tr('所选版本已变化，请重新选择核查项。') : tr('没有符合条件的差异')}
                  </div>
                )}
              </div>
            )}
          </div>
        </Modal>
      )}
    </>
  )
}
