import { useState, useEffect, useRef, useId } from 'react'
import { Search, PauseCircle, Library, CalendarClock, PencilLine, BookOpen, Network } from 'lucide-react'
import { useT } from './i18n'
import { useVisitState } from './navigation'
import { api, failed, format } from './ui'
import type { LibraryView, Match, PausedMatch, SearchExplanation } from '../knowledge'
import { knowledgeDate, liveAge } from './KnowledgeReview'
import { KnowledgeCasesLink } from './KnowledgeConflicts'
import { openKnowledgeHit, resolveKnowledgeHit } from './KnowledgeHit'
import { QuestionCoverage } from './QuestionCoverage'
import { AnswerEvidence } from './AnswerEvidence'
import { PassageLocation, RecallRankDetails, RecallSummary } from './RecallRankDetails'
const scopeName = (scope: string) => (scope === 'platform' ? '平台知识' : '租户知识')
function SearchActions({
  item,
  library,
  paused = false,
}: {
  item: Match | PausedMatch
  library: LibraryView
  paused?: boolean
}) {
  const tr = useT()
  return (
    <div className="kb-hit-actions">
      <button className="btn sm" onClick={() => openKnowledgeHit(item)}>
        <BookOpen size={14} />
        {tr('查看线上原文')}
      </button>
      {(item.scope === 'tenant' || library.canManagePlatform) && (
        <button className="btn sm" onClick={() => openKnowledgeHit(item, 'edit')}>
          {paused ? <CalendarClock size={14} /> : <PencilLine size={14} />}
          {tr(paused ? '复核知识' : '编辑草稿')}
        </button>
      )}
      <KnowledgeCasesLink hit={item} />
    </div>
  )
}

export function SearchTest({
  library,
  recheck,
}: {
  library: LibraryView
  recheck: (signal: AbortSignal) => Promise<void>
}) {
  const tr = useT()

  const form = useId()
  const prefix = form + '-hit-'
  const [text, write] = useVisitState('knowledge.test', ''),
    [answer, edit] = useVisitState('knowledge.answer', ''),
    [result, list] = useVisitState<SearchExplanation | Match[] | undefined>('knowledge.hits', undefined),
    [receivedAt, mark] = useVisitState('knowledge.receivedAt', 0)
  const [external, includeExternal] = useState(false)
  const [pending, set] = useState(false)
  const [checking, check] = useState(false)
  const [syncError, setSyncError] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])
  const pausedList = useRef<HTMLElement>(null)
  const details = Array.isArray(result) ? undefined : result
  const hits = Array.isArray(result) ? result : result?.hits
  // Multiple questions can have different leading documents. A match
  // involved in a contradiction must not appear to be a verified answer.
  const singleLeader =
    !details?.semanticReview &&
    (details?.context?.total ?? 0) <= 1 &&
    !details?.context?.entities?.some((entry) => entry.ambiguous) &&
    details?.evidence?.verdict !== 'conflict' &&
    !details?.evidence?.claims.some((c) => c.status === 'conflict')
  // Advance the server's clock, rather than comparing raw timestamps
  // between machines. This also catches a review interval expiring in place.
  const now = details && receivedAt ? details.evaluatedAt + Math.max(0, Date.now() - receivedAt) : Date.now()
  // Back navigation restores the server snapshot. A review in the editor
  // can change eligibility without changing the published revision.
  const changed = (item: Match | PausedMatch, paused: boolean) => {
    if (!item.entityId || !item.liveRevision) return false
    const current = resolveKnowledgeHit(library, { ...item, mode: 'read' })
    const age = current && liveAge(current, now)
    return (
      !current ||
      age?.paused !== paused ||
      (item.freshnessDays != null && age.days !== item.freshnessDays) ||
      (current.verifiedAt ?? 0) > (details?.evaluatedAt ?? 0)
    )
  }
  const versionMismatch = (snapshot: SearchExplanation) =>
    !!snapshot.indexVersion && !!library.indexVersion && snapshot.indexVersion !== library.indexVersion
  const stale =
    details &&
    (versionMismatch(details) ||
      details.hits.some((hit) => changed(hit, false)) ||
      details.paused.some((hit) => changed(hit, true)))
  async function sync(signal: AbortSignal) {
    check(true)
    setSyncError(false)
    try {
      await recheck(signal)
    } catch {
      if (!signal.aborted) setSyncError(true)
    } finally {
      if (!signal.aborted) check(false)
    }
  }
  function invalidate() {
    active.current?.abort()
    set(false)
    check(false)
    setSyncError(false)
    list(undefined)
  }
  function begin() {
    active.current?.abort()
    active.current = new AbortController()
    check(false)
    setSyncError(false)
    return active.current.signal
  }
  return (
    <section className="kb-test panel">
      <h2>{tr('模拟客户提问')}</h2>
      <p>
        {tr('仅检索已发布的标题、关键词和正文。匹配程度相近时优先引用租户知识。')}{' '}
        {tr('每逾期一个复核周期扣 2 分，最多扣 6 分。')} {tr('已暂停的知识不参与排序。')}
      </p>
      {library.providerIssue && (
        <p className="kb-pause-note" role="status">
          {tr('外部知识配置不可用，请检查服务端配置。')}
        </p>
      )}
      {!!library.providers?.length && (
        <label className="kr-toggle">
          <input
            type="checkbox"
            checked={external}
            disabled={pending}
            onChange={(e) => {
              invalidate()
              includeExternal(e.target.checked)
            }}
          />
          {tr('同时查询外部知识库')} · {library.providers.join(' / ')}
          <small>{tr('仅向已配置的服务发送脱敏问题，外部片段可送至重排服务。')}</small>
        </label>
      )}
      <form
        id={form}
        onSubmit={async (e) => {
          e.preventDefault()
          if (pending || !text.trim()) return
          const signal = begin()
          set(true)
          try {
            const snapshot = await api<SearchExplanation | Match[]>(
              '/knowledge/search',
              {
                query: text,
                explain: true,
                ...(answer.trim() && { answer: answer.trim() }),
                ...(external && { external }),
              },
              'POST',
              AbortSignal.any([signal, AbortSignal.timeout(20000)]),
            )
            if (signal.aborted) return
            list(snapshot)
            mark(Date.now())
            // A platform publication may not generate a tenant event.
            // Reconcile once per explicit query; never resubmit its text.
            if (!Array.isArray(snapshot) && versionMismatch(snapshot)) void sync(signal)
          } catch (e) {
            if (!signal.aborted) {
              list(undefined)
              failed(e)
            }
          } finally {
            if (!signal.aborted) set(false)
          }
        }}
      >
        <input
          autoFocus
          aria-label={tr('模拟问题')}
          value={text}
          maxLength={500}
          disabled={pending}
          onChange={(e) => {
            invalidate()
            write(e.target.value)
          }}
          placeholder={tr('例如，耳机保修期有多久？')}
        />
        <button className="btn primary" disabled={!text.trim() || pending}>
          <Search size={16} />
          {tr('检索')}
        </button>
      </form>
      <div className="ke-draft">
        <label htmlFor={form + '-answer'}>{tr('候选回复')}</label>
        <span id={form + '-hint'}>{tr('可选。仅在工作区核验，留空时检查命中片段。')}</span>
        <small>{answer.length} / 2000</small>
        <textarea
          id={form + '-answer'}
          form={form}
          aria-describedby={form + '-hint'}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          autoComplete="off"
          spellCheck={false}
          rows={2}
          value={answer}
          maxLength={2000}
          placeholder={tr('粘贴回复，按 Ctrl / ⌘ + Enter 逐句核对依据')}
          onChange={(e) => {
            invalidate()
            edit(e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
              e.preventDefault()
              e.currentTarget.form?.requestSubmit()
            }
          }}
        />
      </div>
      {details && (
        <div className="kb-search-summary" role="status">
          <span>
            {tr('检索时间')} {format(details.evaluatedAt)}
          </span>
          <strong>
            {tr('检索命中')} · {details.hits.length}
          </strong>
          {details.matchedAlias && (
            <span>
              {tr('按别名匹配')} · {details.matchedAlias}
            </span>
          )}
          {details.semanticReview && (
            <span className="tag orange">
              {tr(
                details.hits[0]?.retrieval?.graph && !details.hits[0]?.semantic
                  ? '图谱关联需人工核实，不会自动作答。'
                  : '语义候选需人工核实，不会自动作答。',
              )}
            </span>
          )}
          {Object.values(details.semanticStatus ?? {}).some(
            (s) => s === 'unavailable' || s === 'capacity',
          ) && <span className="tag orange">{tr('部分知识库的向量索引不可用，已保留词法检索。')}</span>}
          {!!details.pausedCount && (
            <button
              type="button"
              className="kb-paused-count"
              onClick={() => {
                pausedList.current?.focus({ preventScroll: true })
                pausedList.current?.scrollIntoView({ block: 'start' })
              }}
            >
              <PauseCircle size={14} />
              {tr('已暂停召回')} · {details.pausedCount}
            </button>
          )}
        </div>
      )}
      {details?.recall && <RecallSummary details={details} />}
      {checking ? (
        <p role="status">{tr('正在核对线上版本…')}</p>
      ) : stale && syncError ? (
        <p className="kb-pause-note" role="alert">
          {tr('未能确认检索结果是否仍然有效。')}
          <button type="button" className="btn sm" onClick={() => void sync(begin())}>
            {tr('重试核对')}
          </button>
        </p>
      ) : (
        stale && (
          <p className="kb-pause-note" role="status">
            {tr('线上版本或复核状态已变化。以下为上次检索结果，请重新检索。')}
          </p>
        )
      )}
      {!pending && !stale && !checking && details?.context && (
        <QuestionCoverage context={details.context} hits={details.hits} prefix={prefix} />
      )}
      {!pending && !stale && !checking && details?.evidence && (
        <AnswerEvidence
          key={receivedAt}
          result={details}
          check={details.evidence}
          candidate={!!answer.trim()}
        />
      )}
      {hits === undefined ? (
        <div className="empty">
          <Library size={34} />
          <p>{tr('输入问题，查看命中片段和回答来源。')}</p>
        </div>
      ) : !hits.length && (stale || checking) ? (
        <p>{tr('上次检索没有可召回的内容。')}</p>
      ) : !hits.length && details?.pausedCount ? (
        <p>{tr('匹配的知识均已暂停。客服会建议人工核实，不会用内置说明或模型补答这个问题。')}</p>
      ) : !hits.length && details?.external?.hits.length ? (
        <p>{tr('未命中本地知识，以下为外部候选。')}</p>
      ) : !hits.length ? (
        <div className="empty">{tr('没有命中已发布的知识。请检查发布状态或补充关键词。')}</div>
      ) : (
        hits.map((hit, i) => (
          <div className="kb-hit" id={prefix + i} tabIndex={-1} key={hit.scope + '/' + hit.id + '/' + i}>
            <div className="row">
              {details?.context && <small className="muted">#{i + 1}</small>}
              <span className="tag">{tr(scopeName(hit.scope))}</span>
              <h3>{hit.title}</h3>
              {hit.semantic && (
                <span className="tag">
                  {tr(hit.semantic.model === 'local' ? '本地语义' : '私有语义')} · {tr('余弦相似度')}{' '}
                  {hit.semantic.cosine.toFixed(3)}
                </span>
              )}
              {!i && singleLeader && (
                <span className={'tag ' + (stale || checking ? '' : 'green')}>
                  {tr(stale || checking ? '检索时首选' : '首选')}
                </span>
              )}
              <small className="muted">
                {tr('匹配分')} {hit.score}
              </small>
            </div>
            <PassageLocation location={hit.location} />
            {hit.retrieval && <RecallRankDetails rank={hit.retrieval} hits={hits} />}
            {hit.freshnessDays != null && (
              <div className="kb-hit-fresh">
                <span className={'tag ' + (hit.freshnessPenalty ? 'orange' : 'green')}>
                  <CalendarClock size={13} />
                  {hit.freshnessPenalty ? tr('到期复核') : tr('周期内')}
                  {' · '}
                  {hit.freshnessDays} / {hit.reviewAfterDays ?? 90} {tr('天')}
                </span>
                {hit.sourceUpdatedAt && (
                  <span>
                    {tr('来源更新日期')} {knowledgeDate(hit.sourceUpdatedAt)}
                  </span>
                )}
                {hit.publishedAt && (
                  <span>
                    {tr('正文生效')} {knowledgeDate(hit.publishedAt)}
                  </span>
                )}
                {hit.freshnessAt && (
                  <span>
                    {tr('计时基准')} {knowledgeDate(hit.freshnessAt)}
                  </span>
                )}
                {hit.verifiedAt && (
                  <span>
                    {tr('上次复核')} {format(hit.verifiedAt)}
                  </span>
                )}
                {hit.rankScore != null && hit.freshnessPenalty != null && (
                  <strong>
                    {tr('排序分')} {hit.rankScore} = {tr('匹配分')} {hit.score}
                    {hit.scope === 'tenant' && <> + {tr('租户加分')} 12</>}
                    {' − '}
                    {tr('鲜度降权')} {hit.freshnessPenalty}
                  </strong>
                )}
              </div>
            )}
            <p>{hit.passage}</p>
            <SearchActions item={hit} library={library} />
          </div>
        ))
      )}
      {details?.external && (
        <section className="kr-external" aria-label={tr('外部召回')}>
          <h3>
            <Network size={15} /> {tr('外部召回')} · {details.external.hits.length}
          </h3>
          <small>
            {tr(
              details.external.rerank === 'remote'
                ? '模型重排'
                : details.external.rerank === 'fallback'
                  ? '重排不可用，已采用本地排序'
                  : '本地排序',
            )}{' '}
            · {details.external.elapsedMs} ms
          </small>
          {!!details.external.failed.length && (
            <p role="status">
              {tr('以下来源未响应')} · {details.external.failed.join(' / ')}
            </p>
          )}
          {details.external.hits.map((h, i) => (
            <article key={i}>
              <div className="row">
                <span className="tag">{h.provider}</span>
                <strong>{h.title}</strong>
                {h.relevance !== undefined && (
                  <small>
                    {tr('重排分')} {h.relevance.toFixed(3)}
                  </small>
                )}
              </div>
              <p>{h.passage}</p>
            </article>
          ))}
        </section>
      )}
      {!!details?.pausedCount && (
        <section className="kb-paused" aria-label={tr('已暂停召回')} tabIndex={-1} ref={pausedList}>
          <div className="kb-paused-heading">
            <PauseCircle size={16} />
            <h3>
              {tr('已暂停召回')} · {details.pausedCount}
            </h3>
            {details.paused.length < details.pausedCount && (
              <span>{tr('仅展示前 {n} 篇').replace('{n}', String(details.paused.length))}</span>
            )}
          </div>
          <p>{tr('以下文章已到复核期限，未参与本次检索。按到期时间从早到晚最多列出 8 篇。')}</p>
          {details.paused.map((item) => (
            <article key={item.scope + '/' + item.id} className="kb-paused-row">
              <div>
                <span className="tag">{tr(scopeName(item.scope))}</span>
                <strong>{item.title}</strong>
                <small>
                  {tr('计时基准')} {knowledgeDate(item.freshnessAt)} · {item.freshnessDays} /{' '}
                  {item.reviewAfterDays} {tr('天')}
                </small>
              </div>
              <SearchActions item={item} library={library} paused />
            </article>
          ))}
        </section>
      )}
    </section>
  )
}
